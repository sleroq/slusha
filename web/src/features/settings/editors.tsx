import { createSignal, For, Show } from 'solid-js';
import {
    isAdminOnlySetting,
    type ConfigChat,
    type ConfigField,
} from '../../../../shared/config-contract.ts';
import {
    Button,
    Field,
    Row,
    RowButton,
    Selection,
    Slider,
    Surface,
    Switch,
} from '@slusha/mini-app/ui';
import { labelId, type SectionId, titleFor } from './sections.ts';

type Validation = Record<string, string>;
const takeoverDelayHelpId = 'takeover-delay-help';

function visibleField(key: string, fields: ConfigField[], resetKeys: ReadonlySet<string>) {
    const field = fields.find((item) => item.key === key);
    if (field?.kind !== 'select' || !field.optionsByModel) return field;
    const modelKey =
        key === 'ai.characterNamesReasoningLevel' ? 'ai.characterNamesModel' : 'ai.model';
    const model = fields.find((item) => item.key === modelKey);
    const modelId = resetKeys.has(modelKey) ? model?.inheritedValue : model?.value;
    if (typeof modelId !== 'string') return;
    const options = field.optionsByModel[modelId];
    if (!options?.length) return;
    const chosen = resetKeys.has(key) ? field.inheritedValue : field.value;
    const value = typeof chosen === 'string' && options.includes(chosen) ? chosen : 'default';
    return { ...field, options, value };
}

export function AdminBadge() {
    return (
        <span class="admin-badge">
            <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
            >
                <path d="M12 22s7-3.5 7-10V5l-7-3-7 3v7c0 6.5 7 10 7 10Z" />
                <path d="m9 12 2 2 4-4" />
            </svg>
            Admin only
        </span>
    );
}

const membershipIndicators = {
    member: { label: 'Member', icon: 'm8 12 2.5 2.5L16 9' },
    'not-member': { label: 'Not a member', icon: 'M8 12h8' },
    unverified: { label: 'Unverified', icon: 'M10 9a2 2 0 1 1 3 1.7c-.6.4-1 1-1 1.8m0 3.5h.01' },
} satisfies Record<ConfigChat['membership'], { label: string; icon: string }>;

export function ChatMembership(props: { id: string; status: ConfigChat['membership'] }) {
    return (
        <span class="chat-membership" id={props.id}>
            <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
            >
                <circle cx="12" cy="12" r="9" />
                <path d={membershipIndicators[props.status].icon} />
            </svg>
            {membershipIndicators[props.status].label}
        </span>
    );
}

export function PersonalView(props: {
    chats: ConfigChat[];
    showAdminSettings: boolean;
    showGlobal: boolean;
    fields: ConfigField[];
    saving: boolean;
    validation: Validation;
    resetKeys: ReadonlySet<string>;
    onChange: (field: ConfigField) => void;
    onRaw: (field: ConfigField, value: string) => void;
    inputValue: (field: ConfigField) => string;
    onReset: (field: ConfigField) => void;
    onCancelReset: (key: string) => void;
    isDirty: (field: ConfigField) => boolean;
    onScope: (type: 'private' | 'group') => void;
    onGlobal: () => void;
    onPrompts: () => void;
}) {
    const modelSettingKeys = [
        'ai.reasoningLevel',
        'ai.characterNamesModel',
        'ai.characterNamesReasoningLevel',
        'ai.stickerDescriptionModel',
        'ai.transcriptionModel',
    ];
    const otherSettingGroups = [
        ['locale', 'hateMode'],
        ['shellEnabled'],
        ['ai.businessInstructions', 'ai.businessReplyDelaySeconds'],
    ];
    const model = () =>
        props.fields.find(
            (field): field is Extract<ConfigField, { kind: 'select' }> =>
                field.key === 'ai.model' && field.kind === 'select',
        );
    const chats = (type: ConfigChat['type']) => props.chats.filter((chat) => chat.type === type);
    const hasInlineFields = (keys: readonly string[]) =>
        keys.some((key) => visibleField(key, props.fields, props.resetKeys));
    const inlineFields = (keys: readonly string[]) => (
        <For each={keys}>
            {(key) => {
                const field = () => visibleField(key, props.fields, props.resetKeys);
                return (
                    <Show when={field()}>
                        <SettingField
                            field={field()!}
                            saving={props.saving}
                            error={props.validation[key]}
                            reset={props.resetKeys.has(key)}
                            onChange={props.onChange}
                            onRaw={props.onRaw}
                            inputValue={props.inputValue}
                            onReset={props.onReset}
                            onCancelReset={props.onCancelReset}
                            isDirty={props.isDirty}
                            onOpen={() => {}}
                        />
                    </Show>
                );
            }}
        </For>
    );

    return (
        <>
            <p class="section-heading">Personal settings</p>
            <div class="personal-settings">
                <Show when={model() || hasInlineFields(modelSettingKeys)}>
                    <Surface>
                        <Show when={model()}>
                            <Row class="editor-row">
                                <div class="editor-label">
                                    <span id={labelId('ai.model')}>Model</span>
                                    <AdminBadge />
                                    <Show
                                        when={
                                            model()!.overridden && !props.resetKeys.has('ai.model')
                                        }
                                    >
                                        <Button
                                            class="reset-button"
                                            disabled={props.saving}
                                            aria-label="Revert model to default"
                                            onClick={() => props.onReset(model()!)}
                                        >
                                            ↶
                                        </Button>
                                    </Show>
                                    <Show when={props.resetKeys.has('ai.model')}>
                                        <Button
                                            class="reset-button reset-cancel"
                                            disabled={props.saving}
                                            onClick={() => props.onCancelReset('ai.model')}
                                        >
                                            Keep override
                                        </Button>
                                    </Show>
                                </div>
                                <Show when={props.resetKeys.has('ai.model')}>
                                    <p class="reset-pending">
                                        This setting will be reset when you save.
                                    </p>
                                </Show>
                                <Selection
                                    value={model()!.value ?? ''}
                                    options={model()!.options}
                                    optionLabels={model()!.optionLabels}
                                    optionDescriptions={model()!.optionDescriptions}
                                    disabled={props.saving || !model()!.writable}
                                    labelledBy={labelId('ai.model')}
                                    onChange={(value) => {
                                        const field = model();
                                        if (field) props.onChange({ ...field, value });
                                    }}
                                />
                            </Row>
                        </Show>
                        {inlineFields(modelSettingKeys)}
                    </Surface>
                </Show>
                <For each={otherSettingGroups}>
                    {(keys) => (
                        <Show when={hasInlineFields(keys)}>
                            <Surface>{inlineFields(keys)}</Surface>
                        </Show>
                    )}
                </For>
                <Show when={props.fields.some((field) => field.key === 'ai.prompt')}>
                    <Surface>
                        <RowButton
                            label="Prompts"
                            disabled={props.saving}
                            onClick={props.onPrompts}
                        />
                    </Surface>
                </Show>
            </div>
            <p class="section-heading">Chat settings</p>
            <Surface>
                <RowButton
                    label={
                        props.showAdminSettings ? 'Private Chats Options' : 'Private chat settings'
                    }
                    detail={
                        props.showAdminSettings && chats('private').length === 1
                            ? chats('private')[0].title
                            : undefined
                    }
                    disabled={props.saving || chats('private').length === 0}
                    onClick={() => props.onScope('private')}
                />
                <RowButton
                    label="Group Chats Options"
                    disabled={props.saving || chats('group').length === 0}
                    onClick={() => props.onScope('group')}
                />
                <Show when={props.showGlobal}>
                    <RowButton
                        label="Global Settings"
                        detail={<AdminBadge />}
                        disabled={props.saving}
                        onClick={props.onGlobal}
                    />
                </Show>
            </Surface>
        </>
    );
}

export function ScopeView(props: {
    fields: ConfigField[];
    sections: readonly {
        id: SectionId;
        title: string;
        keys: readonly string[];
    }[];
    saving: boolean;
    onOpen: (id: SectionId) => void;
}) {
    return (
        <Show
            when={props.fields.length > 0}
            fallback={
                <Surface>
                    <p class="empty">No settings are available for this chat.</p>
                </Surface>
            }
        >
            <p class="section-heading">Options</p>
            <Surface>
                <For each={props.sections}>
                    {(section) => (
                        <RowButton
                            label={section.title}
                            disabled={props.saving}
                            onClick={() => props.onOpen(section.id)}
                        />
                    )}
                </For>
            </Surface>
        </Show>
    );
}

export function SettingsLoading(props: { personal: boolean }) {
    return (
        <div class="settings-loading" role="status" aria-label="Loading settings">
            <Show
                when={props.personal}
                fallback={
                    <Surface>
                        <Row class="skeleton-row">
                            <span class="skeleton skeleton-wide" />
                        </Row>
                        <Row class="skeleton-row">
                            <span class="skeleton skeleton-medium" />
                        </Row>
                        <Row class="skeleton-row">
                            <span class="skeleton skeleton-wide" />
                        </Row>
                    </Surface>
                }
            >
                <Surface>
                    <Row class="skeleton-row skeleton-about">
                        <span class="skeleton skeleton-label" />
                        <span class="skeleton skeleton-area" />
                    </Row>
                </Surface>
                <Surface>
                    <Row class="skeleton-row">
                        <span class="skeleton skeleton-wide" />
                    </Row>
                    <Row class="skeleton-row">
                        <span class="skeleton skeleton-medium" />
                    </Row>
                    <Row class="skeleton-row">
                        <span class="skeleton skeleton-wide" />
                    </Row>
                </Surface>
            </Show>
        </div>
    );
}

export function SectionView(props: {
    section: { title: string; keys: readonly string[] };
    adminOnlyScope: boolean;
    fields: ConfigField[];
    saving: boolean;
    validation: Validation;
    resetKeys: Set<string>;
    onChange: (field: ConfigField) => void;
    onRaw: (field: ConfigField, value: string) => void;
    inputValue: (field: ConfigField) => string;
    onReset: (field: ConfigField) => void;
    onCancelReset: (key: string) => void;
    isDirty: (field: ConfigField) => boolean;
    onOpen: (key: string) => void;
}) {
    return (
        <>
            <p class="section-heading">Options</p>
            <Surface>
                <For each={props.section.keys}>
                    {(key) => {
                        const field = () => visibleField(key, props.fields, props.resetKeys);
                        return (
                            <Show when={field()}>
                                <SettingField
                                    field={field()!}
                                    adminOnlyScope={props.adminOnlyScope}
                                    saving={props.saving}
                                    error={props.validation[key]}
                                    reset={props.resetKeys.has(key)}
                                    onChange={props.onChange}
                                    onRaw={props.onRaw}
                                    inputValue={props.inputValue}
                                    onReset={props.onReset}
                                    onCancelReset={props.onCancelReset}
                                    isDirty={props.isDirty}
                                    onOpen={props.onOpen}
                                />
                            </Show>
                        );
                    }}
                </For>
            </Surface>
        </>
    );
}

export function EditorView(props: {
    field: ConfigField | undefined;
    adminOnlyScope: boolean;
    saving: boolean;
    reset: boolean;
    validation: Validation;
    onChange: (field: ConfigField) => void;
    onRaw: (field: ConfigField, value: string) => void;
    inputValue: (field: ConfigField) => string;
    onReset: (field: ConfigField) => void;
    onCancelReset: (key: string) => void;
}) {
    return (
        <Show when={props.field}>
            <p class="section-heading">Items</p>
            <Surface>
                <Row class="editor-row">
                    <div class="editor-label">
                        <span id={labelId(props.field!.key)}>{titleFor(props.field!.key)}</span>
                        <Show when={!props.adminOnlyScope && isAdminOnlySetting(props.field!.key)}>
                            <AdminBadge />
                        </Show>
                        <Show when={props.field!.overridden && !props.reset}>
                            <Button
                                class="reset-button"
                                disabled={props.saving || !props.field!.writable}
                                aria-label={`Revert ${titleFor(props.field!.key)} to default`}
                                onClick={() => props.onReset(props.field!)}
                            >
                                ↶
                            </Button>
                        </Show>
                        <Show when={props.reset}>
                            <Button
                                class="reset-button reset-cancel"
                                disabled={props.saving}
                                onClick={() => props.onCancelReset(props.field!.key)}
                            >
                                Keep override
                            </Button>
                        </Show>
                    </div>
                    <Show when={props.reset}>
                        <p class="reset-pending">This setting will be reset when you save.</p>
                    </Show>
                    <fieldset disabled={props.saving || !props.field!.writable}>
                        <FieldEditor
                            field={props.field!}
                            saving={props.saving}
                            error={props.validation[props.field!.key]}
                            onChange={props.onChange}
                            onRaw={props.onRaw}
                            inputValue={props.inputValue}
                            expanded
                            onReset={props.onReset}
                        />
                    </fieldset>
                    <Show when={!props.field!.writable}>
                        <small class="hint">This setting is read-only.</small>
                    </Show>
                </Row>
            </Surface>
        </Show>
    );
}

type FieldEditorProps = {
    field: ConfigField;
    saving: boolean;
    error?: string;
    expanded?: boolean;
    onChange: (field: ConfigField) => void;
    onRaw: (field: ConfigField, value: string) => void;
    inputValue: (field: ConfigField) => string;
    onReset?: (field: ConfigField) => void;
    onOpen?: (key: string) => void;
};

function SettingField(props: {
    field: ConfigField;
    adminOnlyScope?: boolean;
    saving: boolean;
    error?: string;
    reset: boolean;
    onChange: (field: ConfigField) => void;
    onRaw: (field: ConfigField, value: string) => void;
    inputValue: (field: ConfigField) => string;
    onReset: (field: ConfigField) => void;
    onCancelReset: (key: string) => void;
    isDirty: (field: ConfigField) => boolean;
    onOpen: (key: string) => void;
}) {
    function changeLabel() {
        if (props.isDirty(props.field)) return 'Changed';
        return 'Overridden';
    }

    return (
        <div
            class={[
                'setting-row',
                {
                    'has-error': Boolean(props.error),
                    dirty: props.isDirty(props.field),
                },
            ]}
        >
            <div class="setting-label">
                <span id={labelId(props.field.key)}>{titleFor(props.field.key)}</span>
                <Show when={!props.adminOnlyScope && isAdminOnlySetting(props.field.key)}>
                    <AdminBadge />
                </Show>
                <Show when={!props.reset && (props.field.overridden || props.isDirty(props.field))}>
                    <i role="img" aria-label={changeLabel()} title={changeLabel()} />
                </Show>
                <Show when={props.field.overridden && props.field.writable && !props.reset}>
                    <Button
                        class="reset-button"
                        disabled={props.saving}
                        aria-label={`Revert ${titleFor(props.field.key)} to default`}
                        onClick={() => props.onReset(props.field)}
                    >
                        ↶
                    </Button>
                </Show>
                <Show when={props.reset}>
                    <Button
                        class="reset-button reset-cancel"
                        disabled={props.saving}
                        onClick={() => props.onCancelReset(props.field.key)}
                    >
                        Keep override
                    </Button>
                </Show>
            </div>
            <Show when={props.reset}>
                <p class="reset-pending">This setting will be reset when you save.</p>
            </Show>
            <Show when={props.field.key === 'ai.transcriptionModel'}>
                <p class="hint">
                    Transcribes voice messages unless the chat model accepts audio directly.
                </p>
            </Show>
            <Show when={props.field.key === 'ai.businessInstructions'}>
                <p class="hint" id="business-instructions-help">
                    Applies only to Telegram Business chats. For example, ask Slusha to flag
                    suspected scams.
                </p>
            </Show>
            <Show when={props.field.key === 'ai.businessReplyDelaySeconds'}>
                <p class="hint" id={takeoverDelayHelpId}>
                    After 10 minutes of chat inactivity, Slusha waits this many seconds for you to
                    reply manually before taking over. Set to 0 for no wait.
                </p>
            </Show>
            <fieldset disabled={props.saving || !props.field.writable}>
                <FieldEditor
                    field={props.field}
                    saving={props.saving}
                    error={props.error}
                    onChange={props.onChange}
                    onRaw={props.onRaw}
                    inputValue={props.inputValue}
                    onReset={props.onReset}
                    onOpen={props.onOpen}
                />
            </fieldset>
            <Show when={!props.field.writable}>
                <small class="hint">This setting is read-only.</small>
            </Show>
        </div>
    );
}

function FieldEditor(props: FieldEditorProps) {
    const kind = () => props.field.kind;
    return (
        <>
            <Show when={kind() === 'boolean'}>
                <BooleanField {...props} />
            </Show>
            <Show when={kind() === 'number'}>
                <NumberField {...props} />
            </Show>
            <Show when={kind() === 'range'}>
                <RangeField {...props} />
            </Show>
            <Show when={kind() === 'select'}>
                <SelectField {...props} />
            </Show>
            <Show when={kind() === 'string-list'}>
                <ListField {...props} />
            </Show>
            <Show when={kind() === 'text'}>
                <TextField {...props} />
            </Show>
        </>
    );
}

function BooleanField(props: FieldEditorProps) {
    const field = () => {
        const value = props.field;
        if (value.kind === 'boolean') return value;
        return undefined;
    };

    const value = () => {
        const current = field();
        if (!current) return '';
        if (current.value === true) return 'Enabled';
        if (current.value === false) return 'Disabled';
        return '';
    };

    function change(next: string) {
        const current = field();
        if (!current) return;
        if (next === '') {
            props.onReset?.(current);
            return;
        }
        props.onChange({ ...current, value: next === 'Enabled' });
    }

    return (
        <Show when={field()}>
            <Show
                when={field()!.optional}
                fallback={
                    <Switch
                        checked={field()!.value === true}
                        disabled={props.saving}
                        labelledBy={labelId(field()!.key)}
                        describedBy={errorId(field()!.key, props.error)}
                        invalid={Boolean(props.error)}
                        onChange={(next) => {
                            const current = field();
                            if (current) {
                                props.onChange({
                                    ...current,
                                    value: next,
                                });
                            }
                        }}
                    />
                }
            >
                <Selection
                    value={value()}
                    options={['Enabled', 'Disabled']}
                    optional
                    disabled={props.saving}
                    labelledBy={labelId(field()!.key)}
                    describedBy={errorId(field()!.key, props.error)}
                    invalid={Boolean(props.error)}
                    onChange={change}
                />
            </Show>
            <ValidationMessage field={field()!.key} error={props.error} />
        </Show>
    );
}

function NumberField(props: FieldEditorProps) {
    const field = () => {
        const value = props.field;
        if (value.kind === 'number') return value;
        return undefined;
    };

    return (
        <Show when={field()}>
            <Field error={props.error} errorId={errorId(field()!.key, props.error)}>
                <input
                    type="text"
                    inputmode="decimal"
                    min={field()!.min}
                    max={field()!.max}
                    step={field()!.step}
                    aria-labelledby={labelId(field()!.key)}
                    aria-describedby={errorId(field()!.key, props.error)}
                    aria-invalid={props.error ? 'true' : undefined}
                    value={props.inputValue(field()!)}
                    onInput={(event) => props.onRaw(field()!, event.currentTarget.value)}
                />
            </Field>
        </Show>
    );
}

function RangeField(props: FieldEditorProps) {
    const field = () => {
        const value = props.field;
        if (value.kind === 'range') return value;
        return undefined;
    };

    const describedBy = () => {
        const key = field()!.key;
        const helpId = key === 'ai.businessReplyDelaySeconds' ? takeoverDelayHelpId : undefined;
        return [helpId, errorId(key, props.error)].filter(Boolean).join(' ') || undefined;
    };

    return (
        <Show when={field()}>
            <div class="range-field">
                <output>
                    {field()!.value}
                    {field()!.unit ?? ''}
                </output>
                <Slider
                    value={field()!.value}
                    min={field()!.min}
                    max={field()!.max}
                    step={field()!.step}
                    disabled={props.saving}
                    labelledBy={labelId(field()!.key)}
                    describedBy={describedBy()}
                    invalid={Boolean(props.error)}
                    onChange={(value) => {
                        const current = field();
                        if (current) props.onChange({ ...current, value });
                    }}
                />
                <ValidationMessage field={field()!.key} error={props.error} />
            </div>
        </Show>
    );
}

function SelectField(props: FieldEditorProps) {
    const field = () => {
        const value = props.field;
        if (value.kind === 'select') return value;
        return undefined;
    };
    function change(value: string) {
        const current = field();
        if (!current) return;
        if (value === '') {
            if (current.optional) props.onReset?.(current);
            return;
        }
        props.onChange({ ...current, value });
    }
    return (
        <Show when={field()}>
            <Selection
                value={field()!.value ?? ''}
                options={field()!.options}
                optionLabels={field()!.optionLabels}
                optionDescriptions={field()!.optionDescriptions}
                optional={field()!.optional}
                disabled={props.saving}
                labelledBy={labelId(field()!.key)}
                describedBy={errorId(field()!.key, props.error)}
                invalid={Boolean(props.error)}
                onChange={change}
            />
            <ValidationMessage field={field()!.key} error={props.error} />
        </Show>
    );
}

function TextField(props: FieldEditorProps) {
    const field = () => {
        const value = props.field;
        if (value.kind === 'text') return value;
        return undefined;
    };

    return (
        <Show when={field()}>
            <Field error={props.error} errorId={errorId(field()!.key, props.error)}>
                <Show
                    when={field()!.multiline}
                    fallback={
                        <input
                            type="text"
                            aria-labelledby={labelId(field()!.key)}
                            aria-describedby={errorId(field()!.key, props.error)}
                            aria-invalid={props.error ? 'true' : undefined}
                            maxlength={field()!.maxLength}
                            value={props.inputValue(field()!)}
                            onInput={(event) => props.onRaw(field()!, event.currentTarget.value)}
                        />
                    }
                >
                    <textarea
                        aria-labelledby={labelId(field()!.key)}
                        aria-describedby={
                            [
                                field()!.key === 'ai.businessInstructions'
                                    ? 'business-instructions-help'
                                    : undefined,
                                errorId(field()!.key, props.error),
                            ]
                                .filter(Boolean)
                                .join(' ') || undefined
                        }
                        aria-invalid={props.error ? 'true' : undefined}
                        maxlength={field()!.maxLength}
                        value={props.inputValue(field()!)}
                        onInput={(event) => props.onRaw(field()!, event.currentTarget.value)}
                    />
                </Show>
            </Field>
        </Show>
    );
}

function ListField(props: FieldEditorProps) {
    const [text, setText] = createSignal('');
    const field = () => {
        const value = props.field;
        if (value.kind === 'string-list') {
            return value;
        }
        return undefined;
    };

    function add() {
        const current = field();
        const value = text().trim();
        if (!current || !value) return;
        props.onChange({ ...current, value: [...current.value, value] });
        setText('');
    }

    function remove(index: number) {
        const current = field();
        if (!current) return;
        props.onChange({
            ...current,
            value: current.value.filter((_, itemIndex) => itemIndex !== index),
        });
    }

    return (
        <Show when={field()}>
            <Show
                when={props.expanded}
                fallback={
                    <>
                        <Button
                            class="list-preview"
                            disabled={props.saving}
                            onClick={() => props.onOpen?.(field()!.key)}
                        >
                            {field()!.value.slice(0, 2).join(', ') || 'None'} <span>›</span>
                        </Button>
                        <ValidationMessage field={field()!.key} error={props.error} />
                    </>
                }
            >
                <div class="list-editor">
                    <div class="chips">
                        <For each={field()!.value}>
                            {(item, index) => (
                                <span>
                                    {item}
                                    <button
                                        type="button"
                                        disabled={props.saving}
                                        aria-label={`Remove ${item}`}
                                        onClick={() => remove(index())}
                                    >
                                        ×
                                    </button>
                                </span>
                            )}
                        </For>
                    </div>
                    <div class="add-row">
                        <input
                            value={text()}
                            placeholder="Add item"
                            aria-label={`Add item to ${titleFor(field()!.key)}`}
                            aria-describedby={
                                props.error ? errorId(field()!.key, props.error) : undefined
                            }
                            aria-invalid={props.error ? 'true' : undefined}
                            disabled={props.saving}
                            onInput={(event) => {
                                setText(event.currentTarget.value);
                            }}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    event.preventDefault();
                                    add();
                                }
                            }}
                        />
                        <Button class="button-primary" disabled={props.saving} onClick={add}>
                            Add
                        </Button>
                    </div>
                    <ValidationMessage field={field()!.key} error={props.error} />
                </div>
            </Show>
        </Show>
    );
}

function errorId(key: string, error?: string) {
    if (!error) return undefined;
    return `field-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}-error`;
}

function ValidationMessage(props: { field: string; error?: string }) {
    return (
        <Show when={props.error}>
            <span id={errorId(props.field, props.error)} class="field-error" role="alert">
                {props.error}
            </span>
        </Show>
    );
}
