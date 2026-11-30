admin-only = यह कमांड केवल चैट एडमिन के लिए है।
settings-button = सेटिंग्स
optout-done = आपने इस चैट में अपने नए संदेश AI को भेजना बंद कर दिया है।
optin-done = आपने इस चैट में अपने संदेश फिर से चालू कर दिए हैं।
budget-not-configured = सेट नहीं है
budget-status = साप्ताहिक बजट शेष:
    आप: { $user }
    चैट: { $chat }
budget-user-exhausted = आपका साप्ताहिक बजट समाप्त हो गया है। स्थिति देखने के लिए /budget उपयोग करें।
budget-chat-exhausted = इस चैट का साप्ताहिक बजट समाप्त हो गया है। स्थिति देखने के लिए /budget उपयोग करें।
character-unavailable = कैरेक्टर चयन उपलब्ध नहीं है।
character-none-found = कोई कैरेक्टर नहीं मिला।
character-search-error = Chub.ai पर खोज नहीं हो सकी।
character-default-active = डिफ़ॉल्ट कैरेक्टर सक्रिय है।
character-set-usage = /character set <id> उपयोग करें।
character-selected = कैरेक्टर चुना गया: { $name }
character-select-error = यह कैरेक्टर नहीं चुना जा सका।
character-current = कैरेक्टर: { $name }
    Chub.ai पर कैरेक्टर खोजें।
character-search-button = खोजें
character-return-default = डिफ़ॉल्ट पर लौटें
character-restore-button = { $name } वापस लाएं
character-inline-help-title = किसी चैट से कैरेक्टर खोज खोलें
character-inline-help-text = खोजने के लिए /character उपयोग करें।
character-inline-header-title = Chub.ai पर खोजें
character-inline-header-text = Chub.ai पर कैरेक्टर खोजें। NSFW शामिल करने के लिए /nsfw जोड़ें।
character-inline-header-desc = NSFW परिणामों के लिए /nsfw जोड़ें
character-inline-error-title = खोज विफल
character-inline-empty-title = कोई कैरेक्टर नहीं मिला
character-inline-empty-text = कोई और खोज आज़माएं।
character-inline-next-title = अगला पृष्ठ
character-inline-next-text = Chub.ai पर खोज जारी रखें।
character-set-button = कैरेक्टर सेट करें
character-invalid-action = अमान्य क्रिया।
character-chat-not-found = चैट नहीं मिला।
character-admin-only = केवल चैट एडमिन कैरेक्टर बदल सकते हैं।
character-default-selected = डिफ़ॉल्ट कैरेक्टर चुना गया।
character-user-restored-default = { $user } ने डिफ़ॉल्ट कैरेक्टर वापस सेट किया।
character-user-selected = { $user } ने { $name } को चुना।
character-change-failed = कैरेक्टर नहीं बदला जा सका।
language-usage = /language ru, en, uk, pt, hi, या id उपयोग करें।
language-set = भाषा: { $locale }
shell-admin-only = केवल Slusha एडमिन shell सेटिंग बदल सकते हैं।
shell-usage = /shell on या /shell off उपयोग करें।
shell-set = Shell: { $mode }।
hatemode-on = हेटमोड चालू है।
hatemode-off = हेटमोड बंद है।
lobotomy-confirm = सेशन रीसेट करने और चैट की फ़ाइलें हटाने के लिए /lobotomy confirm भेजें।
lobotomy-reset-failed = चैट की फ़ाइलें नहीं हटाई जा सकीं; सेशन रीसेट नहीं हुआ।
session-reset = सेशन रीसेट हो गया।
image-model-unsupported = चुना गया मॉडल छवियों का समर्थन नहीं करता। सेटिंग्स में छवि-समर्थित मॉडल चुनें।
image-history-unsupported = इस चैट में ऐसी छवियां हैं जिन्हें चुना गया मॉडल नहीं पढ़ सकता। दूसरा मॉडल चुनें या /forget उपयोग करें।
image-session-unsupported = इस सेशन में ऐसी छवियां हैं जिन्हें चुना गया मॉडल नहीं पढ़ सकता। दूसरा मॉडल चुनें या /forget उपयोग करें।
image-unavailable = यह छवि अब उपलब्ध नहीं है या 20 MB सीमा से अधिक है।
reply-failed = उत्तर नहीं बन सका। कृपया फिर से प्रयास करें।
reply-training-denied = OpenCode Go ने इस मॉडल को ब्लॉक किया क्योंकि यह अनुरोध डेटा पर प्रशिक्षण करता है। सेटिंग में ऐसा मॉडल चुनें जिस पर प्रशिक्षण का चिह्न न हो।
help = कमांड:
    /start — अभिवादन और सेटिंग्स (निजी चैट में)
    /help — यह सहायता दिखाएं
    /character — कैरेक्टर देखें, खोजें या बदलें
    /budget — शेष साप्ताहिक बजट देखें
    /optout — इस चैट में अपने नए संदेश AI को न भेजें
    /optin — अपने संदेश फिर से अनुमति दें

    एडमिन कमांड:
    /language <ru|en|uk|pt|hi|id> — चैट की भाषा
    /hatemode — हेटमोड टॉगल करें
    /shell <on|off> — shell टॉगल करें (केवल Slusha एडमिन)
    /forget — नया संवाद संदर्भ शुरू करें
    /lobotomy confirm — संदर्भ रीसेट करें और कार्यक्षेत्र फ़ाइलें हटाएं
