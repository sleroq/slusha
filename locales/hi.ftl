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
reply-failed = उत्तर नहीं बन सका। कृपया फिर से प्रयास करें।
reply-training-denied = OpenCode Go ने इस मॉडल को ब्लॉक किया क्योंकि यह अनुरोध डेटा पर प्रशिक्षण करता है। सेटिंग में ऐसा मॉडल चुनें जिस पर प्रशिक्षण का चिह्न न हो।
trace-usage = मेरे किसी संदेश के जवाब में /trace भेजें।
trace-missing = इस उत्तर के लिए कोई ट्रेस दर्ज नहीं हुआ।
trace-unavailable = Langfuse लिंक अभी उपलब्ध नहीं है।
trace-pending = Langfuse में ट्रेस आने की प्रतीक्षा है…
trace-timeout = ट्रेस अभी तक Langfuse में नहीं आया। बाद में /trace फिर से आज़माएं।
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
business-connected = Slusha अब आपके Telegram Business खाते से जुड़ गया है और चुने गए चैट में आपकी ओर से उत्तर देगा।

    हम क्या और क्यों संग्रहीत करते हैं:
    • चुने गए चैट के संदेश, संपादन और अटैचमेंट मेटाडेटा Slusha के डेटाबेस में सहेजे जाते हैं ताकि संवाद का संदर्भ बना रहे, इतिहास खोजा जा सके और रिमाइंडर चल सकें।
    • प्रत्येक चैट का अपना अलग सत्र और सैंडबॉक्स कार्यक्षेत्र (~/memory.md जैसी फ़ाइलें और नोट्स) होता है और यह आपकी निजी चैट की सेटिंग्स (मॉडल, प्रॉम्प्ट, कैरेक्टर, भाषा) उपयोग करता है।
    • उत्तर तैयार करने के लिए संदेश कॉन्फ़िगर किए गए AI मॉडल प्रदाता को भेजे जाते हैं।
    • हटाए गए संदेश सक्रिय संदर्भ और सहेजे गए इतिहास से हटा दिए जाते हैं।
    • बिज़नेस चैट के लिए ट्रेस रिपोर्टिंग (Langfuse) बंद है — ये बातचीत Langfuse को नहीं भेजी जातीं।

    आप Telegram Settings → Telegram Business → Chatbots में कभी भी चैट सीमित कर सकते हैं या बॉट को डिस्कनेक्ट कर सकते हैं।
business-connected-no-reply = Slusha आपके Telegram Business खाते से जुड़ गया है, लेकिन उत्तर देने की अनुमति अभी बंद है, इसलिए अनुमति चालू करने तक यह उत्तर नहीं देगा।

    हम क्या और क्यों संग्रहीत करते हैं:
    • चुने गए चैट के संदेश, संपादन और अटैचमेंट मेटाडेटा Slusha के डेटाबेस में सहेजे जाते हैं ताकि संवाद का संदर्भ बना रहे, इतिहास खोजा जा सके और रिमाइंडर चल सकें।
    • प्रत्येक चैट का अपना अलग सत्र और सैंडबॉक्स कार्यक्षेत्र (~/memory.md जैसी फ़ाइलें और नोट्स) होता है और यह आपकी निजी चैट की सेटिंग्स (मॉडल, प्रॉम्प्ट, कैरेक्टर, भाषा) उपयोग करता है।
    • उत्तर देते समय संदेश कॉन्फ़िगर किए गए AI मॉडल प्रदाता को भेजे जाते हैं।
    • हटाए गए संदेश सक्रिय संदर्भ और सहेजे गए इतिहास से हटा दिए जाते हैं।
    • बिज़नेस चैट के लिए ट्रेस रिपोर्टिंग (Langfuse) बंद है — ये बातचीत Langfuse को नहीं भेजी जातीं।

    आप Telegram Settings → Telegram Business → Chatbots में कभी भी अनुमतियाँ बदल सकते हैं, चैट सीमित कर सकते हैं या बॉट को डिस्कनेक्ट कर सकते हैं।
business-reply-enabled = उत्तर देने की अनुमति चालू हो गई है। Slusha चुने गए Telegram Business चैट में आपकी ओर से उत्तर देगा।
business-reply-disabled = उत्तर देने की अनुमति बंद है। जब तक आप इसे फिर से चालू नहीं करते, Slusha आपके Telegram Business चैट में उत्तर नहीं देगा।
business-disconnected = Slusha आपके Telegram Business खाते से डिस्कनेक्ट हो गया है और अब आपकी ओर से उत्तर नहीं देगा।
