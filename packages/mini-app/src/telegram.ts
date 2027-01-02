import {
    backButton,
    closingBehavior,
    hapticFeedback,
    init,
    initData,
    mainButton,
    miniApp,
    themeParams,
    viewport,
} from '@tma.js/sdk';

export type TelegramChrome = {
    confirmClosing: boolean;
    backVisible: boolean;
    main: {
        text: string;
        visible: boolean;
        enabled: boolean;
        loading: boolean;
    };
};

export interface TelegramAdapter {
    mount(): string | Promise<string>;
    sync(chrome: TelegramChrome): void;
    notifySuccess(this: void): void;
    dispose(): void;
    readonly nativeBack: boolean;
    readonly nativeMain: boolean;
}

export function createTelegramAdapter(callbacks: {
    onBack: () => void;
    onMain: () => void;
}): TelegramAdapter {
    const cleanups: VoidFunction[] = [];
    let disposed = false;
    let mounted = false;
    let nativeBack = false;
    let nativeMain = false;
    let previousColorScheme: string | undefined;

    function bindTheme() {
        previousColorScheme = document.documentElement.style.colorScheme;
        function applyColorScheme(isDark: boolean) {
            if (isDark) {
                document.documentElement.style.colorScheme = 'dark';
            } else {
                document.documentElement.style.colorScheme = 'light';
            }
        }
        applyColorScheme(themeParams.isDark());
        cleanups.push(themeParams.isDark.subscribe(applyColorScheme));
    }

    function mount() {
        if (mounted) return initData.raw() ?? '';
        mounted = true;

        let cleanupInit: VoidFunction;
        try {
            cleanupInit = init();
        } catch {
            mounted = false;
            throw new Error('Open this app in Telegram to continue.');
        }
        cleanups.push(cleanupInit);

        try {
            initData.restore();
        } catch {
            mounted = false;
            dispose();
            throw new Error('Open this app in Telegram to continue.');
        }
        const auth = initData.raw() ?? '';
        if (!auth) {
            mounted = false;
            dispose();
            throw new Error('Open this app in Telegram to continue.');
        }
        themeParams.mount();
        bindTheme();
        cleanups.push(themeParams.bindCssVars());

        if (miniApp.isSupported()) {
            miniApp.mount();
            cleanups.push(miniApp.bindCssVars());
            if (miniApp.setHeaderColor.isSupported()) miniApp.setHeaderColor('secondary_bg_color');
            if (miniApp.setBgColor.isSupported()) miniApp.setBgColor('secondary_bg_color');
            if (miniApp.setBottomBarColor.isSupported())
                miniApp.setBottomBarColor('bottom_bar_bg_color');
        }
        miniApp.ready();
        if (closingBehavior.isSupported()) closingBehavior.mount();

        if (backButton.isSupported()) {
            backButton.mount();
            nativeBack = true;
            cleanups.push(backButton.onClick(callbacks.onBack));
        }
        if (mainButton.isSupported()) {
            mainButton.mount();
            nativeMain = true;
            cleanups.push(mainButton.onClick(callbacks.onMain));
        }

        void viewport
            .mount()
            .then(() => {
                if (disposed) return;
                cleanups.push(viewport.bindCssVars());
                viewport.expand();
            })
            .catch(() => {
                // Viewport support is optional and must not prevent config loading.
            });
        return auth;
    }

    function sync(chrome: TelegramChrome) {
        if (closingBehavior.isMounted()) {
            if (chrome.confirmClosing) closingBehavior.enableConfirmation();
            else closingBehavior.disableConfirmation();
        }

        if (nativeBack) {
            if (chrome.backVisible) backButton.show();
            else backButton.hide();
        }
        if (nativeMain) {
            mainButton.setParams({
                text: chrome.main.text,
                isVisible: chrome.main.visible,
                isEnabled: chrome.main.enabled,
                isLoaderVisible: chrome.main.loading,
            });
        }
    }

    function notifySuccess() {
        if (mounted && !disposed && hapticFeedback.isSupported())
            hapticFeedback.notificationOccurred('success');
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        if (closingBehavior.isMounted()) closingBehavior.disableConfirmation();
        if (nativeBack) backButton.hide();
        if (nativeMain) {
            mainButton.disable();
            mainButton.hide();
        }
        for (const cleanup of cleanups.reverse()) cleanup();
        if (mainButton.isMounted()) mainButton.unmount();
        if (backButton.isMounted()) backButton.unmount();
        if (closingBehavior.isMounted()) closingBehavior.unmount();
        if (miniApp.isMounted()) miniApp.unmount();
        if (themeParams.isMounted()) themeParams.unmount();
        if (previousColorScheme !== undefined) {
            document.documentElement.style.colorScheme = previousColorScheme;
        }
        nativeBack = false;
        nativeMain = false;
    }

    return {
        mount,
        sync,
        notifySuccess,
        dispose,
        get nativeBack() {
            return nativeBack;
        },
        get nativeMain() {
            return nativeMain;
        },
    };
}
