export const sections = [
    {
        id: 'reply-behavior',
        title: 'Reply behavior',
        keys: [
            'names',
            'tendToReply',
            'tendToReplyProbability',
            'tendToIgnore',
            'tendToIgnoreProbability',
            'randomReplyProbability',
            'responseDelay',
        ],
    },
    {
        id: 'model-and-generation',
        title: 'Model and generation',
        keys: [
            'ai.model',
            'ai.reasoningLevel',
            'ai.characterNamesModel',
            'ai.characterNamesReasoningLevel',
            'availableModels',
            'ai.imageAttachmentFallbackModel',
            'ai.temperature',
            'ai.topK',
            'ai.topP',
            'ai.google.structuredOutputs',
        ],
    },
    {
        id: 'context-and-media',
        title: 'Context and media',
        keys: [
            'ai.messagesToPass',
            'ai.messageMaxLength',
            'ai.includeAttachmentsInHistory',
            'ai.autoRerouteImageAttachments',
            'ai.bytesLimit',
            'filesMaxAge',
            'maxMessagesToStore',
        ],
    },
    {
        id: 'tools',
        title: 'Tools',
        keys: ['shellEnabled', 'javascriptEnabled'],
    },
    {
        id: 'prompts',
        title: 'Prompts',
        keys: [
            'ai.prompt',
            'ai.prePrompt',
            'ai.privateChatPromptAddition',
            'ai.groupChatPromptAddition',
            'ai.commentsPromptAddition',
            'ai.hateModePrompt',
            'ai.finalPrompt',
            'ai.chatActionsToolDescription',
            'startMessage',
        ],
    },
    {
        id: 'language-and-reactions',
        title: 'Language and behavior',
        keys: ['locale', 'hateMode', 'blacklistedReactions', 'nepons'],
    },
    {
        id: 'access',
        title: 'Access',
        keys: ['whitelistEnabled', 'allowedChatIds'],
    },
] as const;

export type SectionId = (typeof sections)[number]['id'];

export function sectionFor(id: string) {
    return sections.find((section) => section.id === id);
}

export function titleFor(key: string) {
    const labels = new Map(
        Object.entries({
            'ai.prompt': 'Character',
            'ai.prePrompt': 'System prompt',
            'ai.chatActionsToolDescription': 'Chat action guidance (not tool schema)',
            'ai.model': 'Model',
            'ai.reasoningLevel': 'Reasoning level',
            'ai.characterNamesModel': 'Character name model',
            'ai.characterNamesReasoningLevel': 'Character name reasoning level',
            'ai.imageAttachmentFallbackModel': 'Image fallback model',
            'ai.autoRerouteImageAttachments': 'Use image fallback automatically',
            availableModels: 'Available models',
            names: 'Names',
            tendToReply: 'Reply when matched',
            tendToIgnore: 'Ignore when matched',
            nepons: 'Fallback replies',
            blacklistedReactions: 'Blocked reactions',
            locale: 'Language',
            hateMode: 'Hate mode',
            shellEnabled: 'Allow shell execution',
            javascriptEnabled: 'Allow JavaScript execution',
            whitelistEnabled: 'Enable chat whitelist',
            allowedChatIds: 'Allowed chat IDs (whitelist)',
        }),
    );
    const last = key.split('.').at(-1) ?? key;
    return (
        labels.get(key) ??
        last.replace(/([A-Z])/g, ' $1').replace(/^./, (value) => value.toUpperCase())
    );
}

export function labelId(key: string) {
    return `field-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}-label`;
}
