// ===== إعدادات Firebase =====
// الصق هنا القيم اللي بتطلع لك من: Firebase Console → Project settings → Your apps → Web app → firebaseConfig
window.FB_CONFIG = {
  service: "main",            // رمز الخدمة (بعدين: banat / gamaa ...). لازم يطابق اسم المستند في Firestore: services/main
  firebase: {
    apiKey: "AIzaSyBr1lo185te6V9VB5bwbZxmpHsB6VxoLjM",
    authDomain: "khedma-f47ee.firebaseapp.com",
    projectId: "khedma-f47ee",
    storageBucket: "khedma-f47ee.firebasestorage.app",
    messagingSenderId: "ا392505842908",
    appId: "1:392505842908:web:1ee431d51449fdc8672819"
  }
};
// كود التطبيق القديم بيقرأ الاسم ده. مش مستخدم في نسخة Firebase.
window.APPS_SCRIPT_URL = "";
