/* fb-api.js — طبقة البيانات لنسخة Firebase (Spark). المرحلة 1:
   دخول/حساب جديد، الفصول، المخدومين، الحضور، أعياد الميلاد.
   بتستبدل الاتصال بـ Apps Script: كل الدوال بترجع نفس الأشكال اللي الواجهة متعودة عليها. */
(function (root) {
  "use strict";

  var ROLE_CLASS = "خادم فصل", ROLE_STAGE = "أمين مرحلة", ROLE_ADMIN = "أمين خدمة";
  var MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
  var COUNTRY_CODE = "20";
  var CACHE_MS = 30000;

  function FBError(msg, extra) { var e = new Error(msg); if (extra) for (var k in extra) e[k] = extra[k]; return e; }

  // ============ أدوات نصوص ============
  function normalizeArabic(s) {
    return (s || "").toString()
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
      .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
      .replace(/[أإآٱ]/g, "ا").replace(/ؤ/g, "و").replace(/ئ/g, "ي").replace(/ى/g, "ي").replace(/ة/g, "ه")
      .replace(/\s+/g, " ").trim().toLowerCase();
  }
  function trim(s) { return (s == null ? "" : s).toString().trim(); }
  // مفتاح الفصل: الاسم بعد التطبيع ومن غير مسافات ولا "/" (عشان يصلح كجزء من اسم مستند)
  function clsKey(c) { return normalizeArabic(c).replace(/[\s\/\\.#$\[\]]+/g, "-"); }
  function ridOf(stage, cls) { return trim(stage) + "__" + clsKey(cls); }
  function toWa(raw) {
    var d = (raw || "").toString().replace(/\D/g, "");
    if (!d) return "";
    if (d.indexOf("00") === 0) d = d.substring(2);
    else if (d.charAt(0) === "0") d = COUNTRY_CODE + d.substring(1);
    else if (COUNTRY_CODE === "20" && d.length === 10 && d.charAt(0) === "1") d = "20" + d;
    return d;
  }
  function isoDate(d) {
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + "-" + (m < 10 ? "0" : "") + m + "-" + (day < 10 ? "0" : "") + day;
  }
  function birthMD(v) {
    if (!v) return null;
    var s = v.toString(), m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return { month: +m[2], day: +m[3] };
    var dmy = s.trim().match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
    if (dmy && +dmy[2] >= 1 && +dmy[2] <= 12) return { month: +dmy[2], day: +dmy[1] };
    return null;
  }
  function randId() {
    var a = "", c = "abcdefghijklmnopqrstuvwxyz0123456789";
    for (var i = 0; i < 12; i++) a += c.charAt(Math.floor(Math.random() * c.length));
    return a;
  }
  function pageOf(list, offset, limit) {
    limit = Number(limit);
    if (!limit || limit < 1) return list;
    offset = Math.max(0, Number(offset) || 0);
    limit = Math.min(limit, 200);
    return { items: list.slice(offset, offset + limit), total: list.length, offset: offset, hasMore: offset + limit < list.length };
  }

  // ============ سنة الخدمة والجمع (نفس منطق Code.gs) ============
  function serviceYearStart(now) { return now.getMonth() >= 9 ? now.getFullYear() : now.getFullYear() - 1; }
  function serviceYearFridays(start) {
    var out = [], d = new Date(start, 9, 1);
    while (d.getDay() !== 5) d.setDate(d.getDate() + 1);
    var end = new Date(start + 1, 8, 30);
    while (d <= end) { out.push(isoDate(d)); d.setDate(d.getDate() + 7); }
    return out;
  }
  function lastFridayOnOrBefore(now) {
    var back = (now.getDay() - 5 + 7) % 7;
    return isoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back));
  }
  function resolveAttendanceDate(user, nowOverride) {
    var now = nowOverride || new Date();
    if (user.role === ROLE_CLASS) {
      if (now.getDay() !== 5) throw FBError("تسجيل الحضور بيشتغل يوم الجمعة بس");
      return isoDate(now);
    }
    var d = lastFridayOnOrBefore(now), today = isoDate(now);
    var past = serviceYearFridays(serviceYearStart(now)).filter(function (x) { return x <= today; });
    if (past.indexOf(d) === -1) throw FBError("مفيش جمعة سابقة في سنة الخدمة الحالية");
    return d;
  }

  // ============ طبقة التخزين (adapter) — بتتبدّل بنسخة وهمية في الاختبار ============
  var DEL = { __del: true };
  function UNION(a) { return { __union: a }; }
  function REMOVE(a) { return { __remove: a }; }

  function makeFirestoreStore(firebase, db) {
    var F = firebase.firestore.FieldValue;
    function conv(v) {
      if (v && v.__del) return F.delete();
      if (v && v.__union) return F.arrayUnion.apply(F, v.__union);
      if (v && v.__remove) return F.arrayRemove.apply(F, v.__remove);
      return v;
    }
    function convObj(o) { var r = {}; Object.keys(o).forEach(function (k) { r[k] = conv(o[k]); }); return r; }
    return {
      get: function (path) { return db.doc(path).get().then(function (s) { return s.exists ? s.data() : null; }); },
      commit: function (ops) {
        var b = db.batch();
        ops.forEach(function (o) {
          var ref = db.doc(o.path);
          if (o.op === "set") b.set(ref, convObj(o.data), o.merge ? { merge: true } : {});
          else if (o.op === "update") b.update(ref, convObj(o.data));
          else if (o.op === "delete") b.delete(ref);
        });
        return b.commit();
      }
    };
  }

  // ============ الواجهة ============
  function create(opts) {
    var store = opts.store, auth = opts.auth, SVC = opts.service || "main", nowFn = opts.now || function () { return new Date(); };
    var sha = opts.sha256;
    var me = null;                       // مستند المستخدم الحالي
    var synced = {};
    var cache = {};                      // مستندات اتقرت (روستر/فهرس/هيكل)
    function P(x) { return "services/" + SVC + "/" + x; }

    function cget(path) {
      var h = cache[path];
      if (h && nowFn().getTime() - h.t < CACHE_MS) return Promise.resolve(h.v);
      return store.get(path).then(function (v) { cache[path] = { t: nowFn().getTime(), v: v }; return v; });
    }
    function cdrop() { cache = {}; }
    function commit(ops) { return store.commit(ops).then(function (r) { cdrop(); return r; }); }

    // ---------- الحسابات ----------
    function emailOf(username) {
      return sha(normUser(username)).then(function (h) { return "u" + h.substring(0, 40) + "@asret-app.example"; });
    }
    function normUser(u) { return trim(u).toLowerCase(); }
    var FAKE_DOMAIN = "@asret-app.example";
    function isRealEmail(e) { return !!e && e.indexOf("@") > 0 && e.indexOf(FAKE_DOMAIN) === -1; }
    function validEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); }
    function usernameKey(username) { return sha(normUser(username)); }
    // الإيميل المربوط باسم المستخدم (لو مفيش: الحسابات القديمة بتدخل بإيميلها الوهمي)
    function loginEmailOf(input) {
      var v = trim(input);
      if (v.indexOf("@") > 0) return Promise.resolve(v);
      return usernameKey(v).then(function (k) {
        return store.get("usernames/" + k).then(function (d) { return d && d.email ? d.email : emailOf(v); }, function () { return emailOf(v); });
      });
    }
    function syncUsernameMapping(u) {
      var em = auth.currentEmail && auth.currentEmail();
      if (!u || !u.username) return Promise.resolve();
      if (!em) return syncServantEntry(u);
      return syncServantEntry(u).then(function () { return usernameKey(u.username); }).then(function (k) {
        return store.get("usernames/" + k).then(function (d) {
          if (d && d.email === em) return;
          return store.commit([{ op: "set", path: "usernames/" + k, data: { email: em, uid: u.uid } }]);
        });
      }).catch(function () {});
    }
    function pub(u) { return { username: u.username, name: u.name, role: u.role, stage: u.stage || "", cls: u.cls || "", svc: u.svc || SVC }; }

    function loadMe(force) {
      if (me && !force) return Promise.resolve(me);
      return auth.ready().then(function (uid) {
        if (!uid) throw FBError("AUTH_REQUIRED");
        return store.get("users/" + uid).then(function (u) {
          if (!u) throw FBError("AUTH_REQUIRED");
          me = u; me.uid = uid;
          if (!synced[uid]) { synced[uid] = true; syncServantEntry(me); }   // مرة في كل جلسة: نحدّث بيانات الخادم في الدليل
          return me;
        });
      });
    }

    function friendlyAuth(e) {
      var c = (e && e.code) || "";
      if (c === "auth/invalid-credential" || c === "auth/wrong-password" || c === "auth/user-not-found" || c === "auth/invalid-login-credentials") return FBError("اسم المستخدم أو كلمة السر غلط");
      if (c === "auth/too-many-requests") return FBError("محاولات كتير. استنى شوية وجرّب تاني");
      if (c === "auth/email-already-in-use") return FBError("اسم المستخدم ده موجود بالفعل");
      if (c === "auth/network-request-failed") return FBError("الاتصال بطيء دلوقتي. جرّب تاني بعد لحظات", { transient: true });
      if (c === "auth/weak-password") return FBError("كلمة السر لازم 6 حروف أو أرقام على الأقل");
      return FBError("حصل خطأ. جرّب تاني بعد لحظات", { transient: true });
    }

    function signIn(username, password) {
      if (!trim(username) || !password) return Promise.reject(FBError("اكتب اسم المستخدم وكلمة السر"));
      // كيبورد الموبايل ساعات بيضيف مسافة آخر كلمة السر: نجرّب الكلمة زي ما هي، ولو فشلت نجرّبها من غير المسافات
      return loginEmailOf(username).then(function (em) {
        return auth.signIn(em, password).catch(function (e) {
          var t = password.trim();
          if (t && t !== password && e && /invalid-credential|wrong-password|invalid-login/.test(e.code || "")) return auth.signIn(em, t);
          throw e;
        });
      }).then(function () {
        me = null; return loadMe(true);
      }).then(function (u) { return syncUsernameMapping(u).then(function () { return { token: "fb", user: pub(u) }; }); }, function (e) {
        if (e && e.message === "AUTH_REQUIRED") return Promise.reject(FBError("الحساب ده مش متفعّل. كلّم أمين الخدمة"));
        return Promise.reject(e && e.code ? friendlyAuth(e) : e);
      });
    }

    function signUp(p) {
      p = p || {};
      var name = trim(p.name), username = trim(p.username), password = (p.password || "").toString().trim(), role = trim(p.role);
      var stage = trim(p.stage), cls = trim(p.cls), code = trim(p.code), phone = trim(p.phone), birth = trim(p.birth);
      var address = trim(p.address), qual = trim(p.qualification), email = trim(p.email).toLowerCase();
      if (!name) return Promise.reject(FBError("اكتب الاسم"));
      if (username.length < 3) return Promise.reject(FBError("اسم المستخدم لازم 3 حروف على الأقل"));
      if (password.length < 6) return Promise.reject(FBError("كلمة السر لازم 6 حروف أو أرقام على الأقل"));
      if ([ROLE_CLASS, ROLE_STAGE, ROLE_ADMIN].indexOf(role) === -1) return Promise.reject(FBError("اختار نوع الخدمة"));
      if (!phone) return Promise.reject(FBError("اكتب رقم التليفون"));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(birth)) return Promise.reject(FBError("اختار تاريخ الميلاد"));
      if (!address) return Promise.reject(FBError("اكتب العنوان"));
      if (!qual) return Promise.reject(FBError("اكتب المؤهل الدراسي"));
      if (!validEmail(email)) return Promise.reject(FBError("اكتب إيميل صحيح (هيتبعتله رابط لو نسيت كلمة السر)"));
      if (!code) return Promise.reject(FBError("اكتب كود التسجيل"));
      if (role !== ROLE_ADMIN && !stage) return Promise.reject(FBError("اختار المرحلة"));
      if (role === ROLE_CLASS && !cls) return Promise.reject(FBError("اكتب اسم الفصل"));
      if (role === ROLE_ADMIN) { stage = ""; cls = ""; }
      if (role === ROLE_STAGE) cls = "";
      var uid;
      var ukey;
      return usernameKey(username).then(function (k) {
        ukey = k;
        return store.get("usernames/" + k).catch(function () { return null; });
      }).then(function (taken) {
        if (taken) throw FBError("اسم المستخدم ده موجود بالفعل");
        return auth.create(email, password);
      }).then(function (id) {
        uid = id;
        var doc = { username: username, name: name, role: role, svc: SVC, stage: stage, cls: cls, clsKey: clsKey(cls),
                    phone: phone, birth: birth, address: address, qualification: qual, signupCode: code, createdAt: nowFn().toISOString() };
        return store.commit([{ op: "set", path: "users/" + uid, data: doc }, { op: "set", path: "usernames/" + ukey, data: { email: email, uid: uid } }]);
      }).then(function () {
        // الكود بيتمسح من المستند بعد ما اتتحقق منه (لو فشل المسح مش مشكلة)
        return store.commit([{ op: "update", path: "users/" + uid, data: { signupCode: DEL } }]).catch(function () {});
      }).then(function () {
        me = null; return loadMe(true);
      }).then(function (u) { return { token: "fb", user: pub(u) }; }, function (e) {
        if (uid) { return auth.removeCurrent().catch(function () {}).then(function () {
          return Promise.reject(FBError("كود التسجيل غلط أو بيانات الحساب مش مظبوطة")); }); }
        return Promise.reject(e && e.code ? friendlyAuth(e) : e);
      });
    }

    function requestReset(input) {
      var v = trim(input);
      if (!v) return Promise.reject(FBError("اكتب اسم المستخدم أو الإيميل"));
      return loginEmailOf(v).then(function (em) {
        if (!isRealEmail(em)) throw FBError("الحساب ده مش مربوط بإيميل. ادخل بكلمة السر القديمة وضيف إيميلك من ملفي، أو كلّم أمين الخدمة");
        return auth.sendReset(em);
      }).then(function () { return { status: "sent" }; }, function (e) { return Promise.reject(e && e.code ? friendlyAuth(e) : e); });
    }
    function setMyEmail(u, newEmail, pw) {
      newEmail = trim(newEmail).toLowerCase();
      if (!validEmail(newEmail)) return Promise.reject(FBError("اكتب إيميل صحيح"));
      if (!pw) return Promise.reject(FBError("اكتب كلمة السر الحالية"));
      return auth.changeEmail(auth.currentEmail(), pw, newEmail).then(function () { return { status: "sent" }; }, function (e) {
        if (e && /invalid-credential|wrong-password/.test(e.code || "")) return Promise.reject(FBError("كلمة السر الحالية غلط"));
        if (e && e.code === "auth/email-already-in-use") return Promise.reject(FBError("الإيميل ده مستخدم بحساب تاني"));
        return Promise.reject(e && e.code ? friendlyAuth(e) : e);
      });
    }

    function signOut() { me = null; cdrop(); return auth.signOut(); }

    // ---------- الهيكل (مراحل وفصول) ----------
    function getStructure() {
      return cget(P("public/structure")).then(function (d) { return (d && d.stages) || {}; });
    }
    function structureOps(stage, cls) {
      var m = {}; m[trim(stage)] = {}; m[trim(stage)][clsKey(cls)] = trim(cls);
      return { op: "set", path: P("public/structure"), data: { stages: m }, merge: true };
    }
    function getPublicClasses(stage) {
      return getStructure().then(function (st) { return classesOf(st, trim(stage)); });
    }
    function classesOf(st, stage) {
      var set = {};
      Object.keys(st).forEach(function (s) {
        if (stage && s !== stage) return;
        Object.keys(st[s]).forEach(function (k) { if (st[s][k]) set[st[s][k]] = true; });
      });
      return Object.keys(set).sort();
    }

    // ---------- الصلاحيات (نفس منطق السيرفر القديم، والـ Rules بتفرضها فعلياً) ----------
    function scopeOf(u, stage, cls) {
      return {
        stage: u.role === ROLE_ADMIN ? trim(stage) : u.stage,
        cls: u.role === ROLE_CLASS ? u.cls : trim(cls)
      };
    }
    function inScope(u, stage, cls) {
      if (u.role === ROLE_ADMIN) return true;
      if (trim(stage) !== u.stage) return false;
      if (u.role === ROLE_CLASS) return clsKey(cls) === clsKey(u.cls);
      return true;
    }

    // ---------- المخدومين: الروستر (مستند لكل فصل) ----------
    function rosterRids(u, stage, cls) {
      var sc = scopeOf(u, stage, cls);
      if (sc.stage && sc.cls) return Promise.resolve([{ rid: ridOf(sc.stage, sc.cls), stage: sc.stage }]);
      return getStructure().then(function (st) {
        var out = [];
        Object.keys(st).forEach(function (s) {
          if (sc.stage && s !== sc.stage) return;
          Object.keys(st[s]).forEach(function (k) {
            if (sc.cls && k !== clsKey(sc.cls)) return;
            out.push({ rid: s + "__" + k, stage: s });
          });
        });
        return out;
      });
    }
    // بترجّع [{sid, rid, rec}] لكل المخدومين في نطاق المستخدم
    function loadStudents(u, stage, cls) {
      return rosterRids(u, stage, cls).then(function (list) {
        return Promise.all(list.map(function (x) {
          return cget(P("rosters/" + x.rid)).then(function (d) {
            var out = [], s = (d && d.students) || {};
            Object.keys(s).forEach(function (sid) { out.push({ sid: sid, rid: x.rid, rec: s[sid] }); });
            return out;
          });
        }));
      }).then(function (arr) { return [].concat.apply([], arr); });
    }
    function nameOf(x) { return trim(x.rec["الاسم"]); }
    function byName(a, b) { var x = normalizeArabic(nameOf(a)), y = normalizeArabic(nameOf(b)); return x < y ? -1 : (x > y ? 1 : 0); }

    function getStudentsByFilter(u, stage, cls) {
      return loadStudents(u, stage, cls).then(function (l) { return l.sort(byName).map(nameOf); });
    }
    function getRoster(u, stage, cls, query, offset, limit) {
      var tokens = normalizeArabic(query || "") ? normalizeArabic(query).split(" ") : [];
      return loadStudents(u, stage, cls).then(function (l) {
        l = l.filter(function (x) {
          var n = normalizeArabic(nameOf(x));
          for (var i = 0; i < tokens.length; i++) if (n.indexOf(tokens[i]) === -1) return false;
          return !!nameOf(x);
        }).sort(byName).map(function (x) {
          return { name: nameOf(x), stage: x.rec["المرحلة"] || "", address: x.rec["العنوان"] || "", phone: x.rec["رقم التليفون"] || "", waPhone: toWa(x.rec["رقم التليفون"]) };
        });
        return pageOf(l, offset, limit);
      });
    }
    function getBirthdays(u, stage, cls, query, fromDate, toDate) {
      var tokens = normalizeArabic(query || "") ? normalizeArabic(query).split(" ") : [];
      var from = birthMD(fromDate), to = birthMD(toDate);
      var fromNum = from ? from.month * 100 + from.day : null, toNum = to ? to.month * 100 + to.day : null;
      return loadStudents(u, stage, cls).then(function (l) {
        var res = [];
        l.forEach(function (x) {
          var n = normalizeArabic(nameOf(x));
          for (var i = 0; i < tokens.length; i++) if (n.indexOf(tokens[i]) === -1) return;
          var md = birthMD(x.rec["تاريخ الميلاد"]);
          if (!md) return;
          res.push({ name: nameOf(x), stage: x.rec["المرحلة"] || "", className: x.rec["الفصل"] || "", waPhone: toWa(x.rec["رقم التليفون"]),
                     day: md.day, month: md.month, monthName: MONTHS[md.month - 1], num: md.month * 100 + md.day });
        });
        if (fromNum !== null && toNum !== null) {
          res = res.filter(function (r) { return fromNum <= toNum ? (r.num >= fromNum && r.num <= toNum) : (r.num >= fromNum || r.num <= toNum); });
        }
        var t = nowFn(), base = fromNum !== null ? fromNum : (t.getMonth() + 1) * 100 + t.getDate();
        res.sort(function (a, b) { return ((a.num - base + 1300) % 1300) - ((b.num - base + 1300) % 1300); });
        return res;
      });
    }

    // ---------- فهرس الأسماء (مستند لكل مرحلة): للبحث السريع وكشف التكرار ----------
    function getIdx(stage) { return cget(P("idx/" + stage)).then(function (d) { return (d && d.e) || {}; }); }
    function idxEntry(rec, rid) { return { n: normalizeArabic(rec["الاسم"]), nm: trim(rec["الاسم"]), rid: rid, cls: trim(rec["الفصل"]) }; }

    function searchStudents(u, query, stage) {
      var q = normalizeArabic(query);
      if (!q) return Promise.resolve([]);
      var tokens = q.split(" ");
      var sc = scopeOf(u, stage, "");
      var stagesP = sc.stage ? Promise.resolve([sc.stage]) : getStructure().then(function (st) { return Object.keys(st); });
      return stagesP.then(function (stages) {
        return Promise.all(stages.map(function (s) { return getIdx(s); }));
      }).then(function (idxs) {
        var hits = [];
        idxs.forEach(function (idx) {
          Object.keys(idx).forEach(function (sid) {
            var e = idx[sid];
            if (u.role === ROLE_CLASS && clsKey(e.cls) !== clsKey(u.cls)) return;
            if (tokens.every(function (t) { return e.n.indexOf(t) !== -1; })) hits.push({ sid: sid, e: e });
          });
        });
        var exact = hits.filter(function (h) { return h.e.n === q; });
        hits = exact.length ? [exact[0]] : hits.slice(0, 15);
        var rids = {}; hits.forEach(function (h) { rids[h.e.rid] = true; });
        return Promise.all(Object.keys(rids).map(function (rid) {
          return cget(P("rosters/" + rid)).then(function (d) { return [rid, d]; });
        })).then(function (pairs) {
          var docs = {}; pairs.forEach(function (p) { docs[p[0]] = p[1]; });
          var out = [];
          hits.forEach(function (h) {
            var d = docs[h.e.rid], rec = d && d.students && d.students[h.sid];
            if (rec) out.push(rec);
          });
          return out;
        });
      });
    }

    // ---------- حفظ مخدوم ----------
    var FIELDS = ["الاسم", "رقم التليفون", "تاريخ الميلاد", "العنوان", "أب الاعتراف", "الفصل", "المرحلة"];
    function cleanRec(data) {
      var r = {};
      FIELDS.forEach(function (f) { r[f] = trim(data[f]); });
      return r;
    }
    function rosterOpsAdd(rid, stage, cls, sid, rec) {
      var students = {}; students[sid] = rec;
      return { op: "set", path: P("rosters/" + rid), data: { svc: SVC, stage: stage, cls: cls, clsKey: clsKey(cls), students: students }, merge: true };
    }
    function rosterOpsRemove(rid, sid) {
      var d = {}; d["students." + sid] = DEL;
      return { op: "update", path: P("rosters/" + rid), data: d };
    }
    function idxOpsSet(stage, sid, entry) {
      var e = {}; e[sid] = entry;
      return { op: "set", path: P("idx/" + stage), data: { e: e }, merge: true };
    }
    function idxOpsRemove(stage, sid) {
      var d = {}; d["e." + sid] = DEL;
      return { op: "update", path: P("idx/" + stage), data: d };
    }

    function saveStudent(u, data) {
      data = data || {};
      if (u.role !== ROLE_ADMIN) { delete data.originalStage; data["المرحلة"] = u.stage; }
      if (u.role === ROLE_CLASS) data["الفصل"] = u.cls;
      var rec = cleanRec(data);
      if (!rec["المرحلة"]) return Promise.reject(FBError("اختار المرحلة"));
      if (!rec["الاسم"]) return Promise.reject(FBError("الاسم مطلوب"));
      if (!rec["الفصل"]) return Promise.reject(FBError("اكتب الفصل"));
      var stage = rec["المرحلة"], cls = rec["الفصل"], rid = ridOf(stage, cls), nameN = normalizeArabic(rec["الاسم"]);
      var originalName = trim(data.originalName);

      // ----- تعديل مخدوم موجود (نفس المخدوم حتى لو الاسم أو الفصل أو المرحلة اتغيّروا) -----
      if (originalName && !data.isNew) {
        var oldStage = u.role === ROLE_ADMIN ? trim(data.originalStage || stage) : u.stage;
        var oldN = normalizeArabic(originalName);
        return getIdx(oldStage).then(function (idx) {
          var found = null;
          Object.keys(idx).forEach(function (sid) {
            if (!found && idx[sid].n === oldN && inScope(u, oldStage, idx[sid].cls)) found = { sid: sid, e: idx[sid] };
          });
          if (!found) throw FBError("المخدوم ده مش موجود بالاسم القديم (ممكن يكون اتعدّل أو اتحذف). ابحث عنه من جديد.");
          if (oldN !== nameN) {
            var clash = Object.keys(idx).some(function (sid) { return sid !== found.sid && idx[sid].n === nameN; });
            if (clash) throw FBError("الاسم ده مستخدم لمخدوم تاني. اكتب اسم مختلف");
          }
          var ops = [], oldRid = found.e.rid;
          if (oldRid !== rid || oldStage !== stage) {
            ops.push(rosterOpsRemove(oldRid, found.sid));
            if (oldStage !== stage) ops.push(idxOpsRemove(oldStage, found.sid));
          }
          ops.push(rosterOpsAdd(rid, stage, cls, found.sid, rec));
          ops.push(idxOpsSet(stage, found.sid, idxEntry(rec, rid)));
          ops.push(structureOps(stage, cls));
          return commit(ops).then(function () { return { status: "updated" }; });
        });
      }

      // ----- مخدوم جديد -----
      return getIdx(stage).then(function (idx) {
        var sameClass = null, others = [];
        Object.keys(idx).forEach(function (sid) {
          if (idx[sid].n !== nameN) return;
          if (idx[sid].rid === rid) sameClass = sid; else others.push({ sid: sid, e: idx[sid] });
        });
        if (sameClass) {   // نفس الاسم في نفس الفصل: بنحدّث بياناته (زي الشيت)
          return commit([rosterOpsAdd(rid, stage, cls, sameClass, rec), idxOpsSet(stage, sameClass, idxEntry(rec, rid)), structureOps(stage, cls)])
            .then(function () { return { status: "updated" }; });
        }
        if (others.length) {
          if (u.role === ROLE_CLASS) throw FBError("المخدوم ده مسجل في فصل تاني. كلّم أمين المرحلة عشان ينقله لفصلك");
          if (others.length > 1) throw FBError("الاسم ده مكرر في أكتر من فصل. عدّله من صفحة المخدوم");
          var o = others[0];   // نقل مباشر لأمين المرحلة/الخدمة
          return cget(P("rosters/" + o.e.rid)).then(function (d) {
            var old = (d && d.students && d.students[o.sid]) || {};
            var moved = {}; FIELDS.forEach(function (f) { moved[f] = old[f] || ""; });
            moved["الفصل"] = cls; moved["المرحلة"] = stage;
            return commit([rosterOpsRemove(o.e.rid, o.sid), rosterOpsAdd(rid, stage, cls, o.sid, moved),
                           idxOpsSet(stage, o.sid, idxEntry(moved, rid)), structureOps(stage, cls)])
              .then(function () { return { status: "moved", fromClass: o.e.cls, toClass: cls }; });
          });
        }
        var sid = randId();
        return commit([rosterOpsAdd(rid, stage, cls, sid, rec), idxOpsSet(stage, sid, idxEntry(rec, rid)), structureOps(stage, cls)])
          .then(function () { return { status: "added" }; });
      });
    }

    function deleteStudent(u, name) {
      var target = normalizeArabic(name);
      if (!target) return Promise.reject(FBError("اسم المخدوم مطلوب"));
      var sc = scopeOf(u, "", "");
      var stagesP = sc.stage ? Promise.resolve([sc.stage]) : getStructure().then(function (st) { return Object.keys(st); });
      return stagesP.then(function (stages) {
        return Promise.all(stages.map(function (s) { return getIdx(s).then(function (idx) { return { s: s, idx: idx }; }); }));
      }).then(function (all) {
        var found = null;
        all.forEach(function (x) {
          Object.keys(x.idx).forEach(function (sid) {
            var e = x.idx[sid];
            if (!found && e.n === target && inScope(u, x.s, e.cls)) found = { s: x.s, sid: sid, e: e };
          });
        });
        if (!found) throw FBError("المخدوم ده مش موجود");
        return commit([rosterOpsRemove(found.e.rid, found.sid), idxOpsRemove(found.s, found.sid)]).then(function () { return { status: "deleted" }; });
      });
    }

    // ---------- الحضور (مستند لكل فصل في كل سنة خدمة: d = { تاريخ الجمعة: [معرّفات الحاضرين] }) ----------
    function yearOfDate(iso) { var y = +iso.slice(0, 4), m = +iso.slice(5, 7); return m >= 10 ? y : y - 1; }
    function attPath(year, rid) { return P("att/" + year + "__" + rid); }
    function getAttendanceDates(u) {
      var now = nowFn(), out = { today: isoDate(now), isFriday: now.getDay() === 5, canRecord: true, date: "", reason: "" };
      try { out.date = resolveAttendanceDate(u, now); } catch (e) { out.canRecord = false; out.reason = e.message; }
      return Promise.resolve(out);
    }
    // الحضور المسجّل للفصول دي في سنة الخدمة: { rid: مستند }
    function loadAtt(students, year) {
      var rids = {}; students.forEach(function (x) { rids[x.rid] = true; });
      return Promise.all(Object.keys(rids).map(function (rid) {
        return cget(attPath(year, rid)).then(function (d) { return [rid, d || {}]; });
      })).then(function (pairs) { var o = {}; pairs.forEach(function (p) { o[p[0]] = p[1]; }); return o; });
    }
    function presentSet(docs, rid, date) {
      var set = {}, d = docs[rid] && docs[rid].d && docs[rid].d[date];
      (d || []).forEach(function (sid) { set[sid] = true; });
      return set;
    }
    function getPresentOnDate(u, stage, cls) {
      var date;
      try { date = resolveAttendanceDate(u, nowFn()); } catch (e) { return Promise.resolve([]); }
      return loadStudents(u, stage, cls).then(function (students) {
        return loadAtt(students, yearOfDate(date)).then(function (docs) {
          return students.filter(function (x) { return presentSet(docs, x.rid, date)[x.sid]; }).sort(byName).map(nameOf);
        });
      });
    }
    // الأسماء غالباً من فصل اتحمّل لسه: نستخدم الروستر المحفوظ مؤقتاً، ولو ناقص نحمّل النطاق كله
    function studentsForNames(u, names) {
      var pre = P("rosters/"), all = [];
      Object.keys(cache).forEach(function (k) {
        if (k.indexOf(pre) !== 0 || !cache[k].v) return;
        var rid = k.substring(pre.length), s = cache[k].v.students || {};
        if (!inScope(u, cache[k].v.stage, cache[k].v.cls)) return;
        Object.keys(s).forEach(function (sid) { all.push({ sid: sid, rid: rid, rec: s[sid] }); });
      });
      var have = {}; all.forEach(function (x) { have[normalizeArabic(nameOf(x))] = true; });
      var ok = names.every(function (n) { return have[normalizeArabic(n)]; });
      if (ok && all.length) return Promise.resolve(all);
      return loadStudents(u, u.role === ROLE_ADMIN ? "" : u.stage, u.role === ROLE_CLASS ? u.cls : "");
    }
    function submitAttendance(u, names, unmarks) {
      var date;
      try { date = resolveAttendanceDate(u, nowFn()); } catch (e) { return Promise.reject(e); }
      return studentsForNames(u, (names || []).concat(unmarks || [])).then(function (students) {
        var lookup = {};
        students.forEach(function (s) { var k = normalizeArabic(nameOf(s)); (lookup[k] = lookup[k] || []).push(s); });
        var marked = [], unmarked = [], notFound = [], byRid = {};
        function slot(s) { return byRid[s.rid] || (byRid[s.rid] = { stage: s.rec["المرحلة"], cls: s.rec["الفصل"], add: [], rem: [] }); }
        (names || []).forEach(function (n) { var l = lookup[normalizeArabic(n)]; if (!l) { notFound.push(n); return; } l.forEach(function (s) { slot(s).add.push(s.sid); }); marked.push(trim(n)); });
        (unmarks || []).forEach(function (n) { var l = lookup[normalizeArabic(n)]; if (!l) { notFound.push(n); return; } l.forEach(function (s) { slot(s).rem.push(s.sid); }); unmarked.push(trim(n)); });
        var ops = [];
        Object.keys(byRid).forEach(function (rid) {
          var b = byRid[rid], yr = yearOfDate(date), base = { svc: SVC, y: yr, stage: b.stage, cls: b.cls, clsKey: clsKey(b.cls) };
          if (b.add.length) { var d1 = {}; for (var k in base) d1[k] = base[k]; d1.d = {}; d1.d[date] = UNION(b.add); ops.push({ op: "set", path: attPath(yr, rid), data: d1, merge: true }); }
          if (b.rem.length) {
            var d2 = {}; for (var k2 in base) d2[k2] = base[k2]; d2.d = {}; d2.d[date] = REMOVE(b.rem);
            ops.push({ op: "set", path: attPath(yr, rid), data: d2, merge: true });
          }
        });
        if (!ops.length) return { status: "success", date: date, marked: marked, unmarked: unmarked, notFound: notFound };
        return commit(ops).then(function () { return { status: "success", date: date, marked: marked, unmarked: unmarked, notFound: notFound }; });
      });
    }

    // ---------- استيراد كشف Excel (الواجهة بتقرا الملف، وهنا المراجعة والحفظ) ----------
    function analyzeImport(u, stage, rows) {
      stage = u.role === ROLE_ADMIN ? trim(stage) : u.stage;
      if (!stage) return Promise.reject(FBError("اختار المرحلة"));
      cdrop();
      return getStructure().then(function (st) {
        var others = Object.keys(st).filter(function (x) { return x !== stage; });
        return Promise.all([getIdx(stage)].concat(others.map(function (x) { return getIdx(x); }))).then(function (all) {
          return { own: all[0], other: all.slice(1) };
        });
      }).then(function (ix) {
        var byN = {}, list = [];
        Object.keys(ix.own).forEach(function (sid) { byN[ix.own[sid].n] = { sid: sid, e: ix.own[sid] }; list.push(ix.own[sid]); });
        var otherN = {};
        ix.other.forEach(function (idx) { Object.keys(idx).forEach(function (sid) { otherN[idx[sid].n] = idx[sid]; }); });
        var seen = {}, out = [];
        (rows || []).forEach(function (r) {
          var name = trim(r.name), n = normalizeArabic(name);
          var cls = u.role === ROLE_CLASS ? u.cls : trim(r.cls);
          var rec = { "الاسم": name, "رقم التليفون": trim(r.phone), "تاريخ الميلاد": trim(r.birth), "العنوان": trim(r.address),
                      "أب الاعتراف": trim(r.confessor), "الفصل": cls, "المرحلة": stage };
          var it = { status: "new", note: "", rec: rec };
          if (!name) { it.status = "error"; it.note = "الاسم ناقص"; }
          else if (!cls) { it.status = "error"; it.note = "الفصل ناقص (اختار فصل للكل أو اكتبه في الكشف)"; }
          else if (seen[n]) { it.status = "dup_file"; it.note = "الاسم متكرر في الكشف"; }
          else {
            seen[n] = true;
            if (byN[n]) { it.status = "exists"; it.sid = byN[n].sid; it.rid = byN[n].e.rid; it.note = "مسجل في فصل " + byN[n].e.cls; }
            else if (otherN[n]) { it.status = "other_stage"; it.note = "نفس الاسم في مرحلة " + otherN[n].rid.split("__")[0] + " فصل " + otherN[n].cls; }
            else {
              var tk = n.split(" "), sim = null;
              list.forEach(function (e) {
                if (sim) return;
                var et = e.n.split(" "), a = tk.length <= et.length ? tk : et, b = tk.length <= et.length ? et : tk;
                if (a.length >= 2 && a.every(function (t) { return b.indexOf(t) !== -1; })) sim = e;
              });
              if (sim) { it.status = "similar"; it.note = "شبه: " + sim.nm + " (فصل " + sim.cls + ")"; }
            }
          }
          out.push(it);
        });
        return out;
      });
    }
    function getImportPreview(u, stage, rows) {
      return analyzeImport(u, stage, rows).then(function (l) {
        return { items: l.map(function (x) { return { status: x.status, note: x.note }; }) };
      });
    }
    function importStudents(u, stage, rows, upd) {
      return analyzeImport(u, stage, rows).then(function (l) {
        stage = u.role === ROLE_ADMIN ? trim(stage) : u.stage;
        var res = { added: 0, updated: 0, unchanged: 0, skipped: [] }, byRid = {}, idxE = {}, structOps = [], cur = {};
        var chain = Promise.resolve();
        l.forEach(function (x) {   // الروستر الحالي للفصول اللي هنحدّث فيها (للدمج بدون مسح الحقول الفاضية)
          if (x.status === "exists" && upd && !cur[x.rid]) cur[x.rid] = store.get(P("rosters/" + x.rid));
        });
        return Promise.all(Object.keys(cur).map(function (k) { return cur[k].then(function (d) { cur[k] = d; }); })).then(function () {
          l.forEach(function (x) {
            var rec = x.rec;
            if (x.status === "error" || x.status === "dup_file") { res.skipped.push({ name: rec["الاسم"], reason: x.note }); return; }
            var rid, sid;
            if (x.status === "exists") {
              if (!upd) { res.unchanged++; return; }
              rid = x.rid; sid = x.sid;
              var old = (cur[rid] && cur[rid].students && cur[rid].students[sid]) || {}, merged = {}, changed = false;
              FIELDS.forEach(function (f) {
                if (f === "الفصل" || f === "المرحلة" || f === "الاسم") { merged[f] = old[f] || rec[f]; return; }
                merged[f] = rec[f] ? rec[f] : (old[f] || "");
                if (merged[f] !== (old[f] || "")) changed = true;
              });
              if (!changed) { res.unchanged++; return; }
              rec = merged; res.updated++;
            } else {
              rid = ridOf(stage, rec["الفصل"]); sid = randId(); res.added++;
              structOps.push(structureOps(stage, rec["الفصل"]));
              (idxE[sid] = idxEntry(rec, rid));
            }
            var g = byRid[rid] || (byRid[rid] = { cls: rec["الفصل"], students: {} });
            g.students[sid] = rec;
          });
          var ops = [];
          Object.keys(byRid).forEach(function (rid) {
            var g = byRid[rid];
            ops.push({ op: "set", path: P("rosters/" + rid), data: { svc: SVC, stage: stage, cls: g.cls, clsKey: clsKey(g.cls), students: g.students }, merge: true });
          });
          if (Object.keys(idxE).length) ops.push({ op: "set", path: P("idx/" + stage), data: { e: idxE }, merge: true });
          var seenS = {}; structOps.forEach(function (o) { var k = JSON.stringify(o.data); if (!seenS[k]) { seenS[k] = 1; ops.push(o); } });
          if (!ops.length) return res;
          return commit(ops).then(function () { return res; });
        });
      });
    }

    // ---------- الإحصائيات ----------
    var STAGE_ORDER = ["أولى ثانوي", "ثانية ثانوي", "ثالثة ثانوي"];
    function stageIdx(st) { var i = STAGE_ORDER.indexOf(st); return i === -1 ? 99 : i; }
    function r1(x) { return Math.round(x * 10) / 10; }
    function pastFridays(now) { var today = isoDate(now); return serviceYearFridays(serviceYearStart(now)).filter(function (x) { return x <= today; }); }
    function dmLabel(iso) { return (+iso.slice(8, 10)) + "/" + (+iso.slice(5, 7)); }

    function statsScope(u, kind, key, stageHint) {
      var isAdmin = u.role === ROLE_ADMIN, isClass = u.role === ROLE_CLASS, stage, cls;
      if (kind === "class") { cls = isClass ? u.cls : trim(key); stage = isAdmin ? trim(stageHint) : u.stage; if (!cls) return null; }
      else if (kind === "stage") { if (isClass) throw FBError("مش من صلاحياتك"); stage = isAdmin ? trim(key) : u.stage; cls = ""; if (!stage) return null; }
      else if (kind === "service") { if (!isAdmin) throw FBError("مش من صلاحياتك"); stage = ""; cls = ""; }
      else throw FBError("نوع الإحصائية غير معروف");
      return { stage: stage, cls: cls };
    }
    function getAttendanceDay(u, kind, key, iso, col, stageHint) {
      var sc;
      try { sc = statsScope(u, kind, key, stageHint); } catch (e) { return Promise.reject(e); }
      if (!sc) return Promise.resolve({ present: 0, total: 0, groups: [] });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || "")) return Promise.reject(FBError("اليوم ده مش موجود"));
      if (iso > isoDate(nowFn())) return Promise.reject(FBError("اليوم ده لسه مجاش"));
      return loadStudents(u, sc.stage, sc.cls).then(function (students) {
        return loadAtt(students, yearOfDate(iso)).then(function (docs) {
          var groups = {}, present = 0;
          students.forEach(function (x) {
            if (!presentSet(docs, x.rid, iso)[x.sid]) return;
            present++;
            var stg = x.rec["المرحلة"] || "", cl = x.rec["الفصل"] || "";
            var label = kind === "service" ? ((stg || "-") + " · " + (cl || "-")) : (cl || "-");
            (groups[label] = groups[label] || { label: label, so: stageIdx(stg), names: [] }).names.push(nameOf(x));
          });
          var list = Object.keys(groups).map(function (k) { groups[k].names.sort(function (a, b) { return a.localeCompare(b, "ar"); }); return groups[k]; });
          list.sort(function (a, b) { return (kind === "service" && a.so !== b.so) ? a.so - b.so : a.label.localeCompare(b.label, "ar"); });
          return { month: iso, day: +iso.slice(8, 10), present: present, total: students.length, groups: list.map(function (g) { return { label: g.label, names: g.names }; }) };
        });
      });
    }
    function getStatsDashboard(u, stageArg, clsArg) {
      var isAdmin = u.role === ROLE_ADMIN, isClass = u.role === ROLE_CLASS;
      var stage = isAdmin ? trim(stageArg) : u.stage, cls = isClass ? u.cls : trim(clsArg);
      var kind = cls ? "class" : (stage ? "stage" : "service"), key = cls ? cls : stage;
      var now = nowFn(), year = serviceYearStart(now), fridays = pastFridays(now);
      return loadStudents(u, stage, cls).then(function (students) {
        return loadAtt(students, year).then(function (docs) {
          var weeks = [], agg = {};
          fridays.forEach(function (iso) {
            var present = 0, per = {};
            students.forEach(function (x) {
              var gk = kind === "service" ? (x.rec["المرحلة"] + "|" + x.rec["الفصل"]) : x.rec["الفصل"];
              var a = per[gk] = per[gk] || { p: 0, t: 0, st: x.rec["المرحلة"] || "", cl: x.rec["الفصل"] || "" };
              a.t++;
              if (presentSet(docs, x.rid, iso)[x.sid]) { present++; a.p++; }
            });
            if (!present) return;
            weeks.push({ month: iso, col: 0, day: +iso.slice(8, 10), ts: new Date(iso + "T00:00:00").getTime(), iso: iso, label: dmLabel(iso),
                         present: present, total: students.length, percentage: r1(present / students.length * 100) });
            Object.keys(per).forEach(function (gk) { var a = per[gk], g = agg[gk] = agg[gk] || { st: a.st, cl: a.cl, p: 0, t: 0 }; g.p += a.p; g.t += a.t; });
          });
          var sumP = 0, sumT = 0, best = null;
          weeks.forEach(function (w) { sumP += w.present; sumT += w.total; if (!best || w.percentage > best.percentage) best = w; });
          var avg = sumT ? r1(sumP / sumT * 100) : 0;
          var classes = kind === "class" ? [] : Object.keys(agg).map(function (gk) {
            var g = agg[gk];
            return { stage: g.st, cls: g.cl, stageOrder: stageIdx(g.st), label: kind === "service" ? ((g.st || "-") + " · " + (g.cl || "-")) : (g.cl || "-"), percentage: g.t ? r1(g.p / g.t * 100) : 0 };
          }).sort(function (a, b) { return (a.stageOrder - b.stageOrder) || a.label.localeCompare(b.label, "ar"); });
          return { kind: kind, key: key, stage: stage, cls: cls, label: cls ? cls : (stage ? stage : "كل الخدمة"), weeks: weeks, avg: avg,
                   absence: weeks.length ? r1(100 - avg) : 0, best: best ? { iso: best.iso, label: best.label, percentage: best.percentage } : null, classes: classes };
        });
      });
    }
    // مخدوم واحد: الجمع اللي اتعقدت (حد من فصله حضر فيها) وحضوره فيها
    function studentSessions(x, now) {
      var year = serviceYearStart(now), list = pastFridays(now);
      return loadAtt([x], year).then(function (docs) {
        var held = {}, d = (docs[x.rid] && docs[x.rid].d) || {};
        return list.map(function (iso) {
          var arr = d[iso] || [];
          return { iso: iso, mark: arr.length ? (arr.indexOf(x.sid) !== -1 ? "p" : "a") : "n" };
        });
      });
    }
    function findOne(u, name, stage) {
      return searchStudents(u, name, stage).then(function (recs) {
        return recs;
      });
    }
    function locate(u, rec) {
      var rid = ridOf(rec["المرحلة"], rec["الفصل"]);
      return cget(P("rosters/" + rid)).then(function (d) {
        var st = (d && d.students) || {}, sid = null, n = normalizeArabic(rec["الاسم"]);
        Object.keys(st).forEach(function (k) { if (!sid && normalizeArabic(st[k]["الاسم"]) === n) sid = k; });
        if (!sid) return null;
        return { sid: sid, rid: rid, rec: st[sid] };
      });
    }
    function getStudentStats(u, name) {
      return findOne(u, name, "").then(function (recs) {
        if (recs.length > 1) return { found: false, ambiguous: recs.map(function (r) { return r["الاسم"]; }) };
        if (!recs.length) return { found: false };
        return locate(u, recs[0]).then(function (x) {
          if (!x) return { found: false };
          return studentSessions(x, nowFn()).then(function (ss) {
            var p = 0, a = 0; ss.forEach(function (s) { if (s.mark === "p") p++; else if (s.mark === "a") a++; });
            return { found: true, name: nameOf(x), present: p, absent: a, percentage: (p + a) ? r1(p / (p + a) * 100) : 0 };
          });
        });
      });
    }
    function getStudentAttendanceCard(u, name, stage) {
      var n = normalizeArabic(name);
      return findOne(u, name, stage).then(function (recs) {
        var rec = recs.filter(function (r) { return normalizeArabic(r["الاسم"]) === n; })[0];
        if (!rec) return { found: false };
        return locate(u, rec).then(function (x) {
          if (!x) return { found: false };
          return studentSessions(x, nowFn()).then(function (ss) {
            var p = 0, a = 0, byMonth = {}, order = [];
            ss.forEach(function (s) {
              if (s.mark === "p") p++; else if (s.mark === "a") a++;
              var k = s.iso.slice(0, 7); if (!byMonth[k]) { byMonth[k] = { list: [], p: 0, a: 0 }; order.push(k); }
              byMonth[k].list.push({ day: +s.iso.slice(8, 10), mark: s.mark });
              if (s.mark === "p") byMonth[k].p++; else if (s.mark === "a") byMonth[k].a++;
            });
            var lastMonth = null;
            order.forEach(function (k) { var m = byMonth[k]; if (m.p + m.a > 0) lastMonth = { label: MONTHS[+k.slice(5, 7) - 1] + " " + k.slice(0, 4), sessions: m.list, present: m.p, absent: m.a }; });
            return { found: true, name: nameOf(x), present: p, absent: a, percentage: (p + a) ? r1(p / (p + a) * 100) : 0, month: lastMonth };
          });
        });
      });
    }
    function getReportMonths() {
      var now = nowFn(), start = serviceYearStart(now), out = [];
      for (var i = 0; i < 12; i++) {
        var idx = (9 + i) % 12, y = idx >= 9 ? start : start + 1;
        if (new Date(y, idx, 1) > now) break;
        out.push({ key: y + "-" + (idx + 1 < 10 ? "0" : "") + (idx + 1), label: MONTHS[idx] + " " + y });
      }
      return out.reverse();
    }
    function monthAttendance(u, monthKey) {
      var now = nowFn(), key = trim(monthKey) || (now.getFullYear() + "-" + (now.getMonth() + 1 < 10 ? "0" : "") + (now.getMonth() + 1));
      var months = getReportMonths(), month = months.filter(function (m) { return m.key === key; })[0];
      if (!month) return Promise.reject(FBError("الشهر ده مش متاح"));
      var y = +key.slice(0, 4), idx = +key.slice(5, 7) - 1, today = isoDate(now);
      var days = [];
      for (var d = 1; d <= 31; d++) { var dt = new Date(y, idx, d); if (dt.getMonth() !== idx) break; if (dt.getDay() === 5) days.push(d); }
      var isos = days.map(function (d) { return key + "-" + (d < 10 ? "0" : "") + d; });
      return loadStudents(u, "", "").then(function (students) {
        return loadAtt(students, yearOfDate(key + "-01")).then(function (docs) {
          var heldRid = {}, heldAny = {};
          isos.forEach(function (iso) {
            if (iso > today) return;
            Object.keys(docs).forEach(function (rid) { var arr = docs[rid].d && docs[rid].d[iso]; if (arr && arr.length) { heldRid[rid + "|" + iso] = true; heldAny[iso] = true; } });
          });
          var out = students.map(function (x) {
            var pr = 0, ab = 0, set = {};
            var marks = isos.map(function (iso) {
              if (!heldRid[x.rid + "|" + iso]) return "n";
              if (presentSet(docs, x.rid, iso)[x.sid]) { pr++; return "p"; }
              ab++; return "a";
            });
            return { name: nameOf(x), stage: x.rec["المرحلة"] || "", cls: x.rec["الفصل"] || "", phone: x.rec["رقم التليفون"] || "", marks: marks, present: pr, absent: ab, pct: (pr + ab) ? pr / (pr + ab) : null };
          });
          out.sort(function (a, b) { return a.name.localeCompare(b.name, "ar"); });
          return { monthKey: key, monthName: MONTHS[idx], monthLabel: month.label, months: months,
                   fridays: days.map(function (d, i) { return { day: d, date: isos[i], held: !!heldAny[isos[i]] }; }), students: out };
        });
      });
    }
    function getMonthlyReport(u, monthKey) {
      return monthAttendance(u, monthKey).then(function (att) {
        att.students.forEach(function (s) { s.visitDate = ""; s.visitType = ""; s.comment = ""; });
        att.students.sort(function (a, b) { return (stageIdx(a.stage) - stageIdx(b.stage)) || a.cls.localeCompare(b.cls, "ar") || a.name.localeCompare(b.name, "ar"); });
        att.scope = u.role === ROLE_ADMIN ? "كل الخدمة" : (u.role === ROLE_STAGE ? u.stage : u.stage + " - " + u.cls);
        return att;
      });
    }

    // ---------- ملفي ----------
    function getMyProfile(u) {
      var sc = u.role === ROLE_ADMIN ? Promise.all([getStructure()]).then(function (a) {
        return Promise.all(Object.keys(a[0]).map(function (st) { return getIdx(st); })).then(function (idxs) { return { st: a[0], idxs: idxs }; });
      }) : Promise.all([getStructure(), getIdx(u.stage)]).then(function (a) { return { st: a[0], idxs: [a[1]] }; });
      return sc.then(function (d) {
        var total = 0, perCls = {}, perStage = [];
        d.idxs.forEach(function (idx) {
          var n = 0;
          Object.keys(idx).forEach(function (sid) {
            var e = idx[sid];
            if (u.role === ROLE_CLASS && clsKey(e.cls) !== clsKey(u.cls)) return;
            n++; perCls[e.rid] = (perCls[e.rid] || 0) + 1;
          });
          total += n; perStage.push(n);
        });
        var cards, table, scope;
        if (u.role === ROLE_CLASS) {
          scope = u.stage + " · " + u.cls;
          cards = [{ label: "عدد المخدومين", value: total }];
        } else if (u.role === ROLE_STAGE) {
          var cl = classesOf(d.st, u.stage);
          scope = u.stage;
          cards = [{ label: "عدد المخدومين", value: total }, { label: "عدد الفصول", value: cl.length }];
          table = { head: ["الفصل", "المخدومين"], rows: Object.keys(d.st[u.stage] || {}).map(function (k) { return [d.st[u.stage][k], perCls[u.stage + "__" + k] || 0]; }) };
        } else {
          var stages = Object.keys(d.st);
          scope = "كل الخدمة";
          cards = [{ label: "عدد المخدومين", value: total }, { label: "عدد المراحل", value: stages.length }, { label: "عدد الفصول", value: classesOf(d.st, "").length }];
          table = { head: ["المرحلة", "المخدومين"], rows: stages.map(function (st, i) { return [st, perStage[i] || 0]; }) };
        }
        var out = { username: u.username, name: u.name, role: u.role, stage: u.stage || "", cls: u.cls || "", phone: u.phone || "", birth: u.birth || "",
                    address: u.address || "", qualification: u.qualification || "", registered: u.createdAt || "", email: (function () { var e = auth.currentEmail ? auth.currentEmail() : ""; return isRealEmail(e) ? e : ""; })(), counts: { scope: scope, cards: cards } };
        if (table) out.counts.table = table;
        return out;
      });
    }
    function updateMyProfile(u, data) {
      data = data || {};
      var patch = { phone: trim(data.phone), birth: trim(data.birth), address: trim(data.address), qualification: trim(data.qualification) };
      if (!patch.phone) return Promise.reject(FBError("اكتب رقم التليفون"));
      return store.commit([{ op: "update", path: "users/" + u.uid, data: patch }]).then(function () {
        for (var k in patch) me[k] = patch[k];
        return syncServantEntry(me).then(function () { return { status: "success" }; });
      });
    }
    function changePassword(u, oldPw, newPw) {
      if (!oldPw) return Promise.reject(FBError("اكتب كلمة السر الحالية"));
      newPw = (newPw || "").toString().trim();
      if (newPw.length < 6) return Promise.reject(FBError("كلمة السر الجديدة لازم 6 حروف أو أرقام على الأقل"));
      return Promise.resolve(auth.currentEmail()).then(function (em) { return auth.changePassword(em, oldPw, newPw); }).then(function () { return { status: "success" }; }, function (e) {
        if (e && (e.code === "auth/invalid-credential" || e.code === "auth/wrong-password" || e.code === "auth/invalid-login-credentials")) return Promise.reject(FBError("كلمة السر الحالية غلط"));
        return Promise.reject(e && e.code ? friendlyAuth(e) : e);
      });
    }
    function getMyPhoto(u) { return Promise.resolve({ photo: u.photo || "" }); }
    function setMyPhoto(u, data, thumb) {
      var patch = { photo: data || DEL, thumb: thumb || DEL };
      return store.commit([{ op: "update", path: "users/" + u.uid, data: patch }]).then(function () {
        u.photo = data || ""; u.thumb = thumb || ""; return { status: "success" };
      });
    }

    // ---------- دليل الخدام (مستند لكل مرحلة؛ كل خادم بيكتب بياناته فيه) ----------
    function svKey(stage) { return trim(stage) || "_admin"; }
    function svEntry(u) {
      return { uid: u.uid, name: u.name, username: u.username, role: u.role, stage: u.stage || "", cls: u.cls || "", birth: u.birth || "", phone: u.phone || "" };
    }
    function syncServantEntry(u) {
      if (!u || !u.uid) return Promise.resolve();
      var e = {}; e[u.uid] = svEntry(u);
      return store.commit([{ op: "set", path: P("sv/" + svKey(u.stage)), data: { e: e }, merge: true }]).catch(function () {});
    }
    function roleLabel(e) { return e.role === ROLE_CLASS ? "خادم فصل " + (e.cls || "") : e.role; }
    function getServantBirthdays(u, fromDate, toDate) {
      if (u.role === ROLE_CLASS) return Promise.reject(FBError("مش من صلاحياتك"));
      var from = birthMD(fromDate), to = birthMD(toDate);
      var fromNum = from ? from.month * 100 + from.day : null, toNum = to ? to.month * 100 + to.day : null;
      var keysP = u.role === ROLE_ADMIN ? getStructure().then(function (st) { return Object.keys(st).concat(["_admin"]); }) : Promise.resolve([u.stage]);
      return keysP.then(function (keys) {
        return Promise.all(keys.map(function (k) { return cget(P("sv/" + k)); }));
      }).then(function (docs) {
        var res = [];
        docs.forEach(function (d) {
          var e = (d && d.e) || {};
          Object.keys(e).forEach(function (uid) {
            var x = e[uid], md = birthMD(x.birth);
            if (!md) return;
            res.push({ name: x.name, username: x.username, roleLabel: roleLabel(x), stage: x.stage || "", day: md.day, month: md.month, monthName: MONTHS[md.month - 1], num: md.month * 100 + md.day });
          });
        });
        if (fromNum !== null && toNum !== null) {
          res = res.filter(function (r) { return fromNum <= toNum ? (r.num >= fromNum && r.num <= toNum) : (r.num >= fromNum || r.num <= toNum); });
        }
        var t = nowFn(), base = fromNum !== null ? fromNum : (t.getMonth() + 1) * 100 + t.getDate();
        res.sort(function (a, b) { return ((a.num - base + 1300) % 1300) - ((b.num - base + 1300) % 1300); });
        return res;
      });
    }

    // ---------- ميزات مراحل جاية: ردود هادية بدل أخطاء تقنية ----------
    var LATER = "الميزة دي هتتفعّل قريباً في النسخة الجديدة";
    var QUIET = { getAbsenceAlerts: [], getPendingTransferRequests: [], getPasswordResets: [], getVisitNotifications: [], getSheetWarnings: [],
                  getServants: [], getComment: null, markVisitsSeen: { status: "success" }, markAbsenceSent: { status: "success" },
                  pushUnsubscribe: { status: "success" }, getServantPhotos: { same: true } };

    // ---------- موزّع الطلبات ----------
    function run(action, a) {
      a = a || [];
      if (Object.prototype.hasOwnProperty.call(QUIET, action)) return Promise.resolve(QUIET[action]);
      return loadMe().then(function (u) {
        var isAdmin = u.role === ROLE_ADMIN, isClass = u.role === ROLE_CLASS;
        switch (action) {
          case "me": return pub(u);
          case "getClasses":
            return getStructure().then(function (st) {
              var l = classesOf(st, isAdmin ? trim(a[0]) : u.stage);
              return isClass ? l.filter(function (c) { return clsKey(c) === clsKey(u.cls); }) : l;
            });
          case "getStudentsByFilter": return getStudentsByFilter(u, a[0], a[1]);
          case "getRoster": return getRoster(u, a[0], a[1], a[2], a[3], a[4]);
          case "getBirthdays": return getBirthdays(u, a[0], a[1], a[2], a[3], a[4]);
          case "searchStudents": return searchStudents(u, a[0], a[1]);
          case "addOrUpdateStudent": return saveStudent(u, a[0]);
          case "deleteStudent": return deleteStudent(u, a[0]);
          case "getServantBirthdays": return getServantBirthdays(u, a[0], a[1]);
          case "getStatsDashboard": return getStatsDashboard(u, a[0], a[1]);
          case "getAttendanceDay": return getAttendanceDay(u, a[0], a[1], a[2], a[3], a[4]);
          case "getStudentStats": return getStudentStats(u, a[0]);
          case "getStudentAttendanceCard": return getStudentAttendanceCard(u, a[0], a[1]);
          case "getReportMonths": return Promise.resolve(getReportMonths());
          case "getStudentsMonthAttendance": return monthAttendance(u, a[0]);
          case "getMonthlyReport": return getMonthlyReport(u, a[0]);
          case "getMyProfile": return getMyProfile(u);
          case "updateMyProfile": return updateMyProfile(u, a[0]);
          case "changePassword": return changePassword(u, a[0], a[1]);
          case "setMyEmail": return setMyEmail(u, a[0], a[1]);
          case "getMyPhoto": return getMyPhoto(u);
          case "setMyPhoto": return setMyPhoto(u, a[0], a[1]);
          case "getImportPreview": return getImportPreview(u, a[0], a[1]);
          case "importStudents": return importStudents(u, a[0], a[1], a[2]);
          case "getAttendanceDates": return getAttendanceDates(u);
          case "getTodayPresent":
          case "getPresentOnDate": return getPresentOnDate(u, a[0], a[1]);
          case "submitAttendance": return submitAttendance(u, a[0], a[1]);
          default: return Promise.reject(FBError(LATER));
        }
      });
    }
    function batch(items) {
      return Promise.all((items || []).map(function (it) {
        return run(it[0], it[1]).then(function (d) { return { ok: true, data: d }; }, function (e) { return { ok: false, error: e.message }; });
      }));
    }

    // مدخل واحد للواجهة (نفس توقيع rpcOnce القديم)
    function rpc(fn, args) {
      switch (fn) {
        case "api": return run(args[1], args[2]);
        case "batch": return batch(args[1]);
        case "signIn": return signIn(args[0], args[1]);
        case "signUp": return signUp(args[0]);
        case "getPublicClasses": return getPublicClasses(args[0]);
        case "requestPasswordReset": return requestReset(args[0]);
        default: return Promise.reject(FBError(LATER));
      }
    }
    return { rpc: rpc, signOut: signOut, _run: run, _internals: { clsKey: clsKey, ridOf: ridOf, resolveAttendanceDate: resolveAttendanceDate } };
  }

  // ============ ربط Firebase الحقيقي ============
  function createReal(firebase, cfg) {
    firebase.initializeApp(cfg.firebase);
    var fa = firebase.auth(), db = firebase.firestore();
    var readyP = new Promise(function (res) { var off = fa.onAuthStateChanged(function (u) { off(); res(u ? u.uid : null); }); });
    var auth = {
      ready: function () { return readyP.then(function (uid) { return fa.currentUser ? fa.currentUser.uid : uid; }); },
      signIn: function (em, pw) { return fa.signInWithEmailAndPassword(em, pw).then(function (c) { return c.user.uid; }); },
      create: function (em, pw) { return fa.createUserWithEmailAndPassword(em, pw).then(function (c) { return c.user.uid; }); },
      removeCurrent: function () { return fa.currentUser ? fa.currentUser.delete() : Promise.resolve(); },
      signOut: function () { return fa.signOut(); },
      currentEmail: function () { return fa.currentUser ? (fa.currentUser.email || "") : ""; },
      sendReset: function (em) { return fa.sendPasswordResetEmail(em); },
      changeEmail: function (em, pw, newEmail) {
        return fa.signInWithEmailAndPassword(em, pw).then(function (c) { return c.user.verifyBeforeUpdateEmail(newEmail); });
      },
      changePassword: function (em, oldPw, newPw) {
        return fa.signInWithEmailAndPassword(em, oldPw).then(function (c) { return c.user.updatePassword(newPw); });
      }
    };
    function sha256(s) {
      var bytes = new TextEncoder().encode(s);
      return crypto.subtle.digest("SHA-256", bytes).then(function (buf) {
        return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
      });
    }
    return create({ store: makeFirestoreStore(firebase, db), auth: auth, service: cfg.service, sha256: sha256 });
  }

  root.FBApp = { create: create, createReal: createReal, makeFirestoreStore: makeFirestoreStore, DEL: DEL, UNION: UNION, REMOVE: REMOVE, normalizeArabic: normalizeArabic };
  if (typeof module !== "undefined" && module.exports) module.exports = root.FBApp;
})(typeof window !== "undefined" ? window : globalThis);
