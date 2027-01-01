import { parseSkillSettingKey } from '../../../../shared/config-contract.ts';

export const sections = [
    {
        id: 'reply-behavior',
        title: 'Reply behavior',
        keys: [
            'names',
            'tendToReply',
            'tendToReplyProbability',
            'tendToIgnoreProbability',
            'randomReplyProbability',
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
            'ai.stickerDescriptionModel',
            'ai.transcriptionModel',
        ],
    },
    {
        id: 'context-and-media',
        title: 'Context and media',
        keys: ['ai.contextRotationPercent', 'ai.historyRebuildEvents'],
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
        ],
    },
    {
        id: 'skills',
        title: 'Skills',
        keys: [],
    },
    {
        id: 'language-and-reactions',
        title: 'Language and behavior',
        keys: ['locale', 'hateMode'],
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

export function sectionForField(key: string) {
    if (parseSkillSettingKey(key)) return sectionFor('skills');
    return sections.find((section) => section.keys.some((item) => item === key));
}

const fieldLabels = new Map(
    Object.entries({
        'ai.prompt': 'Character',
        'ai.businessInstructions': 'Secretary instructions',
        'ai.businessReplyDelaySeconds': 'Takeover delay',
        'ai.prePrompt': 'System prompt',
        'ai.model': 'Model',
        'ai.reasoningLevel': 'Reasoning level',
        'ai.characterNamesModel': 'Character name model',
        'ai.characterNamesReasoningLevel': 'Character name reasoning level',
        'ai.transcriptionModel': 'Transcription model',
        'ai.stickerDescriptionModel': 'Sticker description model',
        'ai.contextRotationPercent': 'Context rotation threshold',
        'ai.historyRebuildEvents': 'Events to keep when rebuilding context',
        names: 'Names',
        tendToReply: 'Reply when matched',
        locale: 'Language',
        hateMode: 'Hate mode',
        shellEnabled: 'Allow shell execution',
        javascriptEnabled: 'Allow JavaScript execution',
        whitelistEnabled: 'Enable chat whitelist',
        allowedChatIds: 'Allowed chat IDs (whitelist)',
    }),
);

export function titleFor(key: string) {
    const skill = parseSkillSettingKey(key);
    if (skill) return `${skill.name}: ${skill.part === 'body' ? 'Markdown' : 'Description'}`;
    const last = key.split('.').at(-1) ?? key;
    return (
        fieldLabels.get(key) ??
        last.replace(/([A-Z])/g, ' $1').replace(/^./, (value) => value.toUpperCase())
    );
}

export function labelId(key: string) {
    return `field-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}-label`;
}
