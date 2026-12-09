صفحة الانضمام لجروبات الواتساب — الموقع الأصلي (nativoya)
1) Supabase -> SQL Editor: شغّل db/migration_join_links.sql  (آمن لو اتشغل مرتين، وشغّله قبل الرفع)
   ** لازم تشغّله تاني دلوقتي: اتضاف فيه أعمدة جديدة: عدد اللغات وإظهار الأماكن الفاضلة **
2) انسخ الملفات دي على نفس المسارات في الريبو، commit، وسيب Vercel يعمل deploy للباك إند:
   db/migration_join_links.sql   (جديد)
   config/joinLinks.js           (جديد)
   routes/join.js                (جديد)
   tests/join-links.test.js      (جديد، اختياري)
   server.js                     (سطرين بس: استدعاء الراوت + app.use("/api/join"))
   package.json                  (اتضاف الاختبار لسكريبت test)
3) نفس الريبو بيتنشر على GitHub Pages (nativoya.click)، فالملفات دي هتتنشر معاه:
   join.html                     الصفحة العامة: nativoya.click/join.html   <- ده اللينك اللي هتبعته
   pages/dashboard-join.html     صفحة الهيد ليدر لإدارة الجروبات
   pages/dashboard-admin.html    اتضاف فيه زرار "🔗 لينكات الانضمام" في القايمة الجانبية بس

بعد الرفع: لو لينك الصفحة اتبعت قبل كده على الفيس، الفيس بيحتفظ بالمعاينة القديمة. افتح developers.facebook.com/tools/debug والصق اللينك واضغط Scrape Again.
