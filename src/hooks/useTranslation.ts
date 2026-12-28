import { useCallback, useSyncExternalStore } from "react";
import { isArPathname } from "../lib/arRoutes";

type Translations = Record<string, Record<string, string>>;

const translations: Translations = {
  en: {
    home: "Home",
    courses: "Courses",
    certificates: "Certificates",
    about: "About",
    signIn: "Sign In",
    enrollNow: "Enroll Now",
    exploreCourses: "Explore Courses",
    watchFreePreview: "Watch Free Preview",
    studentsEnrolled: "Students Enrolled",
    satisfactionRate: "Satisfaction Rate",
    premiumCourses: "Premium Courses",
    browseByCategory: "Browse by Category",
    mostPopularCourses: "Most Popular Courses",
    mostPopularArticles: "Most Popular Articles",
    viewAll: "View All",
    free: "Free",
    premium: "Premium",
    hours: "h",
    whyUs: "Why Us",
    builtForSeriousEngineers: "Built for Serious Engineers",
    secureAntiPiracyStreaming: "Secure, Anti-Piracy Streaming",
    quizzesVerifiedCertificates: "Quizzes & Verified Certificates",
    flexiblePaymentMethods: "Flexible Payment Methods",
    whatEngineersSay: "What Engineers Say",
    yourInstructor: "Your Instructor",
    commonQuestions: "Common Questions",
    readyToPowerUp: "Ready to Power Up Your Career?",
    getStartedFree: "Get Started Free",
    viewCoursePricing: "View Course Pricing",
    courseCatalog: "Course Catalog",
    myDashboard: "My Dashboard",
    support: "Support",
    adminPanel: "Admin Panel",
    logout: "Logout",
    login: "Login",
    register: "Register",
    username: "Username",
    password: "Password",
    confirmPassword: "Confirm Password",
    name: "Name",
    email: "Email",
    createAccount: "Create Account",
    alreadyHaveAccount: "Already have an account?",
    dontHaveAccount: "Don't have an account?",
    enterUsername: "Enter your username",
    enterPassword: "Enter your password",
    enterName: "Enter your full name",
    enterEmail: "Enter your email address",
    welcomeBack: "Welcome Back",
    loginToContinue: "Login to continue your learning journey",
    joinPlatform: "Join the Platform",
    startLearning: "Start learning from industry experts",
    featured: "FEATURED",
    curriculum: "CURRICULUM",
    testimonials: "TESTIMONIALS",
    faq: "FAQ",
    submit: "Submit",
    cancel: "Cancel",
    send: "Send",
    subject: "Subject",
    message: "Message",
    createTicket: "Create Support Ticket",
    myTickets: "My Tickets",
    open: "Open",
    inProgress: "In Progress",
    resolved: "Resolved",
    closed: "Closed",
    reply: "Reply",
    writeReply: "Write your reply...",
    noTickets: "No tickets yet",
    createFirstTicket: "Create your first support ticket",
    technical: "Technical",
    billing: "Billing",
    content: "Content",
    general: "General",
    priority: "Priority",
    low: "Low",
    medium: "Medium",
    high: "High",
    urgent: "Urgent",
    // Course detail
    courseOverview: "Course Overview",
    courseContent: "Course Content",
    instructor: "Instructor",
    whatYouWillLearn: "What You Will Learn",
    thisCourseIncludes: "This Course Includes",
    lifetimeAccess: "Lifetime access",
    mobileAccess: "Access on mobile",
    certificateCompletion: "Certificate of completion",
    drmProtected: "Content-protected streaming",
    enrollForFree: "Enroll for Free",
    buyNow: "Buy Now",
    youAreEnrolled: "You Are Enrolled",
    continueLearning: "Continue Learning",
    locked: "Locked",
    // Quiz
    takeQuiz: "Take Quiz",
    question: "Question",
    of: "of",
    next: "Next",
    previous: "Previous",
    finish: "Finish",
    yourScore: "Your Score",
    passed: "Passed",
    failed: "Failed",
    retakeQuiz: "Retake Quiz",
    correct: "Correct",
    incorrect: "Incorrect",
    explanation: "Explanation",
    // Certificate
    myCertificates: "My Certificates",
    noCertificates: "No certificates yet",
    completeCourse: "Complete a course to earn your first certificate",
    certificateNumber: "Certificate Number",
    issuedDate: "Issued Date",
    verify: "Verify",
    download: "Download",
    share: "Share",
    print: "Print",
    // Admin
    dashboard: "Dashboard",
    totalUsers: "Total Users",
    totalCourses: "Total Courses",
    totalEnrollments: "Total Enrollments",
    totalRevenue: "Total Revenue",
    openTickets: "Open Tickets",
    manageCourses: "Manage Courses",
    addCourse: "Add Course",
    editCourse: "Edit Course",
    deleteCourse: "Delete Course",
    allTickets: "All Tickets",
    status: "Status",
    actions: "Actions",
    updateStatus: "Update Status",
    // Payment
    paymentMethods: "Payment Methods",
    creditCard: "Credit Card",
    instapay: "InstaPay",
    vodafoneCash: "Vodafone Cash",
    ewallets: "E-Wallets",
    bankTransfer: "Bank Transfer",
    payNow: "Pay Now",
    transactionSuccessful: "Transaction Successful",
    transactionFailed: "Transaction Failed",
    phoneRequired: "Phone number is required",
    redirectingToPayment: "Redirecting to payment gateway...",
    verifyingPayment: "Verifying payment...",
    pleaseWait: "Please wait, do not close this page",
    tryAgain: "Try Again",
    paymentGatewayNotConfigured: "Payment gateway is not configured. Please contact support.",
    // Misc
    loading: "Loading...",
    error: "Error",
    success: "Success",
    save: "Save",
    edit: "Edit",
    delete: "Delete",
    confirm: "Confirm",
    areYouSure: "Are you sure?",
    cancelAction: "This action cannot be undone.",
    // New keys
    forgotPassword: "Forgot password?",
    loginSuccess: "Welcome back! Login successful.",
    registerSuccess: "Account created successfully! Welcome aboard.",
    searchCourses: "Search courses...",
    // ✅ i18n FIX (pre-launch audit): these keys were referenced but missing —
    // the fallback rendered the raw key ("skipToContent") to real users.
    skipToContent: "Skip to main content",
    loadingError: "Something went wrong while loading this page.",
    myCourses: "My Courses",
    noEnrolledCourses: "No courses enrolled yet",
    noEnrolledCoursesDesc: "Browse our catalog and start learning today",
    continueCourse: "Continue Learning",
    completed: "Completed",
    lastAccessed: "Last accessed",
    progress: "Progress",
    verified: "Verified",
    filters: "Filters",
    instructorBio: "Eng. Ahmed Elbaz (AhmedEtap) is a Power Systems Design Engineer and practical ETAP instructor (B.Sc. in Electrical Engineering, Mansoura University, 2016), currently pursuing a Pre-Master in Power Analysis, with full-lifecycle experience spanning site execution, electrical design, industrial maintenance, and smart grid engineering. He currently works at Electrical Power Systems Est. (EPSE) in Saudi Arabia, contributing to major Saudi Electricity Grid and Saudi Aramco projects involving DMS, ADMS, and FLISR systems using ETAP, zenon, and PowerWorld Simulator, within a firm specializing since 1989 in smart network management, SCADA/HMI control and monitoring, real-time critical asset management, and metering. Prior to EPSE, he worked on hospital and bank ELV/electrical installations, commercial mall design (AutoCAD, DIALux, Egyptian Code), port equipment maintenance at Damietta Port, and MV/LV electrical maintenance of transformers, switchgear, turbines, and motors (11 kV, 6.6 kV, and LV) at SEGAS LNG (Damietta LNG / DLNG), one of Egypt's two LNG export complexes (5 Mt/yr capacity). Through AhmedEtap, he delivers hands-on Arabic training focused on real-world ETAP project applications.",
    instructorBioAr: "المهندس أحمد الباز (أحمد إيتاب — AhmedEtap) مهندس تصميم نظم قوى كهربية ومدرّس عملي لبرنامج ETAP — بكالوريوس الهندسة الكهربية من جامعة المنصورة (دفعة 2016)، ويدرس حاليًا تمهيدي الماجستير في تحليل نظم القوى (Pre-Master in Power Analysis)، بخبرة تغطي دورة حياة المشروع الكهربي بالكامل: التنفيذ بالموقع، التصميم، الصيانة الصناعية، وهندسة الشبكات الذكية. يعمل حاليًا مهندس تصميم نظم قوى في Electrical Power Systems Est. (EPSE) — مؤسسة أنظمة الطاقة الكهربية — بالمملكة العربية السعودية، ويشارك في مشاريع كبرى لشبكة الكهرباء السعودية وأرامكو السعودية تشمل أنظمة DMS وADMS وFLISR باستخدام ETAP وzenon وPowerWorld Simulator — داخل شركة متخصصة منذ عام 1989 في الإدارة الذكية للشبكات (Smart Network Management)، وأنظمة المراقبة والتحكم SCADA/HMI، وإدارة الأصول الحرجة في الزمن الحقيقي، والعدادات وقياس جودة الطاقة. قبل الانضمام إلى EPSE: عمل في تأسيسات كهربية وأنظمة ELV بالمستشفيات والبنوك، وتصميم المراكز التجارية (AutoCAD وDIALux والكود المصري)، وصيانة معدات ميناء دمياط، وصيانة كهربية MV/LV للمحولات ولوحات المفاتيح والتوربينات والمحركات (11 ك.ف و6.6 ك.ف وجهد منخفض) في مجمّع السداس للغاز المسيل SEGAS LNG (دمياط للغاز المسيل — DLNG)، أحد مجمّعَي تصدير الغاز المسيل في مصر بطاقة 5 ملايين طن سنويًا — ومن خلال علامة AhmedEtap يقدّم تدريبًا عمليًا بالعربية يركّز على تطبيقات مشاريع ETAP الحقيقية.",
    yearsExperience: "Years Experience",
    coursesTaught: "Courses Taught",
    studentsReached: "Students Reached",
    instructorRole: "Power Systems Design Engineer & Practical ETAP Instructor",
    instructorRoleAr: "مهندس تصميم نظم قوى ومدرّس ETAP عملي",
    // Profile page
    myProfile: "My Profile",
    editProfile: "Edit Profile",
    securitySettings: "Security Settings",
    changePassword: "Change Password",
    accountSettings: "Account Settings",
    // Email verification
    emailVerification: "Email Verification",
    emailVerified: "Verified",
    emailNotVerified: "Not Verified",
    sendVerificationEmail: "Send Verification Email",
    verificationEmailSent: "Verification email sent successfully",
    emailVerifiedDesc: "Your email has been verified",
    emailNotVerifiedDesc: "Your email is not verified yet",
    resendIn: "Resend in",
    // Forgot & Reset Password
    forgotPasswordTitle: "Forgot your password?",
    forgotPasswordDesc: "No worries! Enter your email address and we'll send you a link to reset your password.",
    sendResetLink: "Send Reset Link",
    resetLinkSent: "Check your email!",
    resetLinkSentDesc: "If an account exists for this email, you'll receive a password reset link shortly.",
    resendResetLink: "Resend Link",
    resetPasswordTitle: "Create New Password",
    resetPasswordDesc: "Enter a new password for your account. Make sure to choose a strong password you haven't used before.",
    newPassword: "New Password",
    confirmPasswordReset: "Confirm Password",
    resetPassword: "Reset Password",
    passwordResetSuccess: "Password Reset Successful!",
    passwordResetSuccessDesc: "Your password has been changed successfully. You can now sign in with your new password.",
    backToLogin: "Back to login",
    requestNewLink: "Request New Link",
    invalidResetLink: "Invalid or Expired Link",
    invalidResetLinkDesc: "This password reset link is invalid or has expired. Please request a new one.",
    passwordStrength: "Password strength",
    passwordRequirements: "Password requirements:",
    atLeast8Chars: "At least 8 characters",
    upperLowerLetters: "Uppercase and lowercase letters",
    atLeastOneNumber: "At least one number",
    passwordsMatch: "Passwords match",
    passwordsDoNotMatch: "Passwords do not match",
  },
  ar: {
    home: "الرئيسية",
    courses: "الكورسات",
    certificates: "الشهادات",
    about: "عن الموقع",
    signIn: "تسجيل الدخول",
    enrollNow: "سجل الآن",
    exploreCourses: "استعرض الكورسات",
    watchFreePreview: "شاهد معاينة مجانية",
    studentsEnrolled: "طلاب مسجلين",
    satisfactionRate: "نسبة الرضا",
    premiumCourses: "كورسات متميزة",
    browseByCategory: "تصفح حسب الفئة",
    mostPopularCourses: "أشهر الكورسات",
    mostPopularArticles: "أشهر المقالات",
    viewAll: "عرض الكل",
    free: "مجاني",
    premium: "مدفوع",
    hours: "س",
    whyUs: "لماذا نحن",
    builtForSeriousEngineers: "مبني لمهندسين محترفين",
    secureAntiPiracyStreaming: "بث آمن محمي من النسخ",
    quizzesVerifiedCertificates: "اختبارات وشهادات موثقة",
    flexiblePaymentMethods: "طرق دفع مرنة",
    whatEngineersSay: "ماذا يقول المهندسون",
    yourInstructor: "مدربك",
    commonQuestions: "أسئلة شائعة",
    readyToPowerUp: "جاهز لتطوير مسيرتك المهنية؟",
    getStartedFree: "ابدأ مجاناً",
    viewCoursePricing: "عرض الأسعار",
    courseCatalog: "قائمة الكورسات",
    myDashboard: "لوحة التحكم",
    support: "الدعم الفني",
    adminPanel: "لوحة الإدارة",
    logout: "تسجيل الخروج",
    login: "تسجيل الدخول",
    register: "إنشاء حساب",
    username: "اسم المستخدم",
    password: "كلمة المرور",
    confirmPassword: "تأكيد كلمة المرور",
    name: "الاسم",
    email: "البريد الإلكتروني",
    createAccount: "إنشاء حساب",
    alreadyHaveAccount: "لديك حساب بالفعل؟",
    dontHaveAccount: "ليس لديك حساب؟",
    enterUsername: "أدخل اسم المستخدم",
    enterPassword: "أدخل كلمة المرور",
    enterName: "أدخل اسمك الكامل",
    enterEmail: "أدخل بريدك الإلكتروني",
    welcomeBack: "مرحباً بعودتك",
    loginToContinue: "سجل الدخول لمتابعة رحلتك التعليمية",
    joinPlatform: "انضم للمنصة",
    startLearning: "ابدأ التعلم من خبراء الصناعة",
    featured: "متميز",
    curriculum: "المنهج",
    testimonials: "آراء الطلاب",
    faq: "الأسئلة الشائعة",
    submit: "إرسال",
    cancel: "إلغاء",
    send: "إرسال",
    subject: "الموضوع",
    message: "الرسالة",
    createTicket: "إنشاء تذكرة دعم",
    myTickets: "تذاكري",
    open: "مفتوحة",
    inProgress: "قيد المعالجة",
    resolved: "محلولة",
    closed: "مغلقة",
    reply: "رد",
    writeReply: "اكتب ردك...",
    noTickets: "لا توجد تذاكر",
    createFirstTicket: "أنشئ تذكرة الدعم الأولى",
    technical: "تقني",
    billing: "فواتير",
    content: "محتوى",
    general: "عام",
    priority: "الأولوية",
    low: "منخفضة",
    medium: "متوسطة",
    high: "عالية",
    urgent: "عاجلة",
    // Course detail
    courseOverview: "نظرة عامة",
    courseContent: "محتوى الكورس",
    instructor: "المدرب",
    whatYouWillLearn: "ماذا ستتعلم",
    thisCourseIncludes: "يتضمن هذا الكورس",
    lifetimeAccess: "وصول مدى الحياة",
    mobileAccess: "وصول من الموبايل",
    certificateCompletion: "شهادة إتمام",
    drmProtected: "بث محمي",
    enrollForFree: "سجل مجاناً",
    buyNow: "اشتر الآن",
    youAreEnrolled: "أنت مسجل",
    continueLearning: "متابعة التعلم",
    locked: "مغلق",
    // Quiz
    takeQuiz: "بدء الاختبار",
    question: "سؤال",
    of: "من",
    next: "التالي",
    previous: "السابق",
    finish: "إنهاء",
    yourScore: "درجتك",
    passed: "ناجح",
    failed: "راسب",
    retakeQuiz: "إعادة الاختبار",
    correct: "صحيح",
    incorrect: "خاطئ",
    explanation: "التفسير",
    // Certificate
    myCertificates: "شهاداتي",
    noCertificates: "لا توجد شهادات",
    completeCourse: "أكمل كورس للحصول على شهادتك الأولى",
    certificateNumber: "رقم الشهادة",
    issuedDate: "تاريخ الإصدار",
    verify: "تحقق",
    download: "تحميل",
    share: "مشاركة",
    print: "طباعة",
    // Admin
    dashboard: "لوحة التحكم",
    totalUsers: "إجمالي المستخدمين",
    totalCourses: "إجمالي الكورسات",
    totalEnrollments: "إجمالي التسجيلات",
    totalRevenue: "إجمالي الإيرادات",
    openTickets: "تذاكر مفتوحة",
    manageCourses: "إدارة الكورسات",
    addCourse: "إضافة كورس",
    editCourse: "تعديل كورس",
    deleteCourse: "حذف كورس",
    allTickets: "جميع التذاكر",
    status: "الحالة",
    actions: "إجراءات",
    updateStatus: "تحديث الحالة",
    // Payment
    paymentMethods: "طرق الدفع",
    creditCard: "بطاقة ائتمان",
    instapay: "انستا باي",
    vodafoneCash: "فودافون كاش",
    ewallets: "محافظ إلكترونية",
    bankTransfer: "تحويل بنكي",
    payNow: "ادفع الآن",
    transactionSuccessful: "تمت العملية بنجاح",
    transactionFailed: "فشلت العملية",
    phoneRequired: "رقم الموبايل مطلوب",
    redirectingToPayment: "جاري التحويل لبوابة الدفع...",
    verifyingPayment: "جاري التحقق من الدفع...",
    pleaseWait: "يرجى الانتظار، لا تغلق هذه الصفحة",
    tryAgain: "حاول مرة أخرى",
    paymentGatewayNotConfigured: "بوابة الدفع غير مضبوطة. يرجى التواصل مع الدعم الفني.",
    // Misc
    loading: "جاري التحميل...",
    error: "خطأ",
    success: "نجاح",
    save: "حفظ",
    edit: "تعديل",
    delete: "حذف",
    confirm: "تأكيد",
    areYouSure: "هل أنت متأكد؟",
    cancelAction: "لا يمكن التراجع عن هذا الإجراء.",
    // New keys
    forgotPassword: "نسيت كلمة المرور؟",
    loginSuccess: "مرحباً بعودتك! تم تسجيل الدخول بنجاح.",
    registerSuccess: "تم إنشاء الحساب بنجاح! مرحباً بك.",
    searchCourses: "ابحث عن كورسات...",
    skipToContent: "تخطَّ إلى المحتوى الرئيسي",
    loadingError: "حدث خطأ أثناء تحميل هذه الصفحة.",
    myCourses: "كورساتي",
    noEnrolledCourses: "لا توجد كورسات مسجل بها",
    noEnrolledCoursesDesc: "تصفح الكتالوج وابدأ التعلم اليوم",
    continueCourse: "متابعة التعلم",
    completed: "مكتمل",
    lastAccessed: "آخر وصول",
    progress: "التقدم",
    verified: "موثق",
    filters: "تصفية",
    instructorBio: "Eng. Ahmed Elbaz (AhmedEtap) is a Power Systems Design Engineer and practical ETAP instructor (B.Sc. in Electrical Engineering, Mansoura University, 2016), currently pursuing a Pre-Master in Power Analysis, with full-lifecycle experience spanning site execution, electrical design, industrial maintenance, and smart grid engineering. He currently works at Electrical Power Systems Est. (EPSE) in Saudi Arabia, contributing to major Saudi Electricity Grid and Saudi Aramco projects involving DMS, ADMS, and FLISR systems using ETAP, zenon, and PowerWorld Simulator, within a firm specializing since 1989 in smart network management, SCADA/HMI control and monitoring, real-time critical asset management, and metering. Prior to EPSE, he worked on hospital and bank ELV/electrical installations, commercial mall design (AutoCAD, DIALux, Egyptian Code), port equipment maintenance at Damietta Port, and MV/LV electrical maintenance of transformers, switchgear, turbines, and motors (11 kV, 6.6 kV, and LV) at SEGAS LNG (Damietta LNG / DLNG), one of Egypt's two LNG export complexes (5 Mt/yr capacity). Through AhmedEtap, he delivers hands-on Arabic training focused on real-world ETAP project applications.",
    instructorBioAr: "المهندس أحمد الباز (أحمد إيتاب — AhmedEtap) مهندس تصميم نظم قوى كهربية ومدرّس عملي لبرنامج ETAP — بكالوريوس الهندسة الكهربية من جامعة المنصورة (دفعة 2016)، ويدرس حاليًا تمهيدي الماجستير في تحليل نظم القوى (Pre-Master in Power Analysis)، بخبرة تغطي دورة حياة المشروع الكهربي بالكامل: التنفيذ بالموقع، التصميم، الصيانة الصناعية، وهندسة الشبكات الذكية. يعمل حاليًا مهندس تصميم نظم قوى في Electrical Power Systems Est. (EPSE) — مؤسسة أنظمة الطاقة الكهربية — بالمملكة العربية السعودية، ويشارك في مشاريع كبرى لشبكة الكهرباء السعودية وأرامكو السعودية تشمل أنظمة DMS وADMS وFLISR باستخدام ETAP وzenon وPowerWorld Simulator — داخل شركة متخصصة منذ عام 1989 في الإدارة الذكية للشبكات (Smart Network Management)، وأنظمة المراقبة والتحكم SCADA/HMI، وإدارة الأصول الحرجة في الزمن الحقيقي، والعدادات وقياس جودة الطاقة. قبل الانضمام إلى EPSE: عمل في تأسيسات كهربية وأنظمة ELV بالمستشفيات والبنوك، وتصميم المراكز التجارية (AutoCAD وDIALux والكود المصري)، وصيانة معدات ميناء دمياط، وصيانة كهربية MV/LV للمحولات ولوحات المفاتيح والتوربينات والمحركات (11 ك.ف و6.6 ك.ف وجهد منخفض) في مجمّع السداس للغاز المسيل SEGAS LNG (دمياط للغاز المسيل — DLNG)، أحد مجمّعَي تصدير الغاز المسيل في مصر بطاقة 5 ملايين طن سنويًا — ومن خلال علامة AhmedEtap يقدّم تدريبًا عمليًا بالعربية يركّز على تطبيقات مشاريع ETAP الحقيقية.",
    yearsExperience: "سنوات خبرة",
    coursesTaught: "كورس تم تدريسه",
    studentsReached: "طالب وصل إليهم",
    instructorRole: "مهندس تصميم نظم قوى ومدرّس ETAP عملي",
    instructorRoleAr: "مهندس تصميم نظم قوى ومدرّس ETAP عملي",
    // Profile page
    myProfile: "الملف الشخصي",
    editProfile: "تعديل الملف الشخصي",
    securitySettings: "إعدادات الأمان",
    changePassword: "تغيير كلمة المرور",
    accountSettings: "إعدادات الحساب",
    // Email verification
    emailVerification: "التحقق من البريد الإلكتروني",
    emailVerified: "موثق",
    emailNotVerified: "غير موثق",
    sendVerificationEmail: "إرسال بريد التحقق",
    verificationEmailSent: "تم إرسال بريد التحقق بنجاح",
    emailVerifiedDesc: "تم التحقق من بريدك الإلكتروني",
    emailNotVerifiedDesc: "بريدك الإلكتروني غير موثق بعد",
    resendIn: "إعادة إرسال بعد",
    // Forgot & Reset Password
    forgotPasswordTitle: "نسيت كلمة المرور؟",
    forgotPasswordDesc: "لا تقلق! أدخل بريدك الإلكتروني وسنرسل لك رابط لإعادة تعيين كلمة المرور.",
    sendResetLink: "إرسال رابط إعادة التعيين",
    resetLinkSent: "تحقق من بريدك الإلكتروني!",
    resetLinkSentDesc: "إذا كان هناك حساب مرتبط بهذا البريد، ستتلقى رابط إعادة تعيين كلمة المرور قريباً.",
    resendResetLink: "إعادة إرسال الرابط",
    resetPasswordTitle: "إنشاء كلمة مرور جديدة",
    resetPasswordDesc: "أدخل كلمة المرور الجديدة لحسابك. تأكد من اختيار كلمة مرور قوية لم تستخدمها من قبل.",
    newPassword: "كلمة المرور الجديدة",
    confirmPasswordReset: "تأكيد كلمة المرور",
    resetPassword: "إعادة تعيين كلمة المرور",
    passwordResetSuccess: "تم إعادة التعيين بنجاح!",
    passwordResetSuccessDesc: "تم تغيير كلمة المرور بنجاح. يمكنك الآن تسجيل الدخول باستخدام كلمة المرور الجديدة.",
    backToLogin: "العودة لتسجيل الدخول",
    requestNewLink: "طلب رابط جديد",
    invalidResetLink: "رابط غير صالح أو منتهي",
    invalidResetLinkDesc: "رابط إعادة تعيين كلمة المرور غير صالح أو منتهي الصلاحية. يرجى طلب رابط جديد.",
    passwordStrength: "قوة كلمة المرور",
    passwordRequirements: "متطلبات كلمة المرور:",
    atLeast8Chars: "8 أحرف على الأقل",
    upperLowerLetters: "حرف كبير وحرف صغير",
    atLeastOneNumber: "رقم واحد على الأقل",
    passwordsMatch: "كلمات المرور متطابقة",
    passwordsDoNotMatch: "كلمات المرور غير متطابقة",
  },
};

// ─── Global shared language store ───
// Previously each useTranslation() caller owned an independent useState that was
// synced from localStorage in an effect. That caused two real bugs:
//   1. Live language switching only re-rendered the component that called
//      setLang (e.g. Navbar switched to Arabic while the Home hero stayed
//      English until a full reload).
//   2. A mount-order race: every instance wrote its initial "en" to
//      localStorage before reading the stored value, so late-mounting lazy
//      chunks could read the transient "en" and permanently revert the UI.
// A module-level store + useSyncExternalStore gives every consumer the same
// synchronously-initialized value and live updates on switch.
type Lang = "en" | "ar";

// ✅ LANG DEFAULT (owner directive 2026-12-28): English is the site-wide
// default. Arabic is applied ONLY from an explicit user choice stored in
// localStorage["language"] by the Navbar toggle — never from
// navigator.language or Accept-Language, so the raw HTML and the post-JS
// DOM always agree on one default (en/ltr) for crawlers.
function readStoredLang(): Lang {
  // ✅ /ar/ ROUTES (phase 1, owner brief 2026-12-28): a /ar-prefixed URL IS
  // the Arabic version of the page — the URL wins at boot so the raw HTML
  // (lang=ar + Arabic meta + hreflang) and the post-JS DOM stay in lockstep.
  // Everything else keeps the site-wide contract: English default, Arabic
  // only from the explicit localStorage["language"] toggle — never from
  // navigator.language or Accept-Language.
  if (typeof window !== "undefined" && isArPathname(window.location.pathname)) {
    return "ar";
  }
  try {
    const stored = localStorage.getItem("language");
    return stored === "ar" ? "ar" : "en";
  } catch {
    return "en";
  }
}

let currentLang: Lang = readStoredLang();
const langListeners = new Set<() => void>();

// ✅ LANG/SEO UNIFICATION (owner directive 2026-12-28): data-lang must
// always match lang/dir — the stale `data-lang="ar"` next to `lang="en"`
// observed in the Googlebot Live Test came from updating lang/dir without
// data-lang. All three attributes now move together, in lockstep with
// public/rtl-detect.js (which shares the SAME localStorage key + default).
function applyDocumentLang(lang: Lang): void {
  document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
  document.documentElement.lang = lang;
  document.documentElement.dataset.lang = lang;
}

// Apply the persisted language to <html> once at module load so first paint
// already has the correct direction/attribute.
if (typeof document !== "undefined") {
  applyDocumentLang(currentLang);
}

function setGlobalLang(newLang: Lang): void {
  if (newLang === currentLang) return;
  currentLang = newLang;
  try {
    localStorage.setItem("language", newLang);
  } catch { /* storage blocked */ }
  applyDocumentLang(newLang);
  langListeners.forEach((fn) => {
    fn();
  });
}

function subscribeLang(callback: () => void): () => void {
  langListeners.add(callback);
  return () => { langListeners.delete(callback); };
}

export function useTranslation() {
  const lang = useSyncExternalStore(
    subscribeLang,
    () => currentLang,
    () => "en" as Lang
  );

  const t = useCallback(
    (key: string): string => {
      return translations[lang][key] || key;
    },
    [lang]
  );

  const setLang = useCallback((newLang: "en" | "ar") => {
    setGlobalLang(newLang);
  }, []);

  return { t, lang, setLang };
}

export type { Translations };
