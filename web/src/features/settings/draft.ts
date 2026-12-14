import { createStore, reconcile, snapshot } from 'solid-js';
import type {
    ConfigField,
    ConfigOperation,
    ConfigValue,
} from '../../../../shared/config-contract.ts';

type DraftState = {
    fields: ConfigField[];
    baseline: Record<string, ConfigValue>;
    rawInputs: Record<string, string>;
    validation: Record<string, string>;
    resetKeys: Record<string, boolean>;
};

function copy<T>(value: T): T {
    // SAFETY: draft values are schema-owned structured-clone values, and snapshot preserves their shape.
    return structuredClone(snapshot(value as object)) as T;
}

function valuesEqual(left: ConfigValue, right: ConfigValue | undefined) {
    return JSON.stringify(left) === JSON.stringify(right);
}

export function createSettingsDraft() {
    const [state, setState] = createStore<DraftState>({
        fields: [],
        baseline: {},
        rawInputs: {},
        validation: {},
        resetKeys: {},
    });

    function errorFor(field: ConfigField, raw: string | undefined): string | undefined {
        if (field.kind === 'number') {
            if (raw !== undefined) {
                if (raw === '') {
                    if (!field.optional) return 'Enter a number.';
                } else if (!Number.isFinite(Number(raw))) {
                    return 'Enter a valid number.';
                }
            }

            if (field.value !== null) {
                if (field.step === 1 && !Number.isInteger(field.value)) {
                    return 'Enter a whole number.';
                }
                if (field.min !== undefined && field.value < field.min) {
                    return `Use ${field.min} or greater.`;
                }
                if (field.max !== undefined && field.value > field.max) {
                    return `Use ${field.max} or less.`;
                }
            } else if (!field.optional) {
                return 'Enter a number.';
            }
        }

        if (field.kind === 'text') {
            if (!field.optional && field.value === '') {
                return 'This field is required.';
            }
            if (field.maxLength !== undefined && (field.value?.length ?? 0) > field.maxLength) {
                return `Use ${field.maxLength} characters or fewer.`;
            }
        }

        if (field.kind === 'select' && !field.optional && field.value === null) {
            return 'Choose a value.';
        }

        if (field.kind === 'boolean' && !field.optional && field.value === null) {
            return 'Choose a value.';
        }

        return undefined;
    }

    function applyValidation(current: DraftState, field: ConfigField) {
        const error = errorFor(field, current.rawInputs[field.key]);
        if (error === undefined) delete current.validation[field.key];
        else current.validation[field.key] = error;
    }

    function install(data: { fields: ConfigField[] }) {
        const fields = copy(data.fields);
        const baseline = Object.fromEntries(fields.map((field) => [field.key, copy(field.value)]));
        setState((current) => {
            reconcile(fields, 'key')(current.fields);
            current.baseline = baseline;
            current.rawInputs = {};
            current.validation = {};
            current.resetKeys = {};
        });
    }

    function isDirty(field: ConfigField) {
        const raw = state.rawInputs[field.key];
        if (field.kind === 'number' && raw !== undefined) {
            if (raw === '') return true;
            if (!Number.isFinite(Number(raw))) return true;
        }
        return (
            Boolean(state.resetKeys[field.key]) ||
            !valuesEqual(field.value, state.baseline[field.key])
        );
    }

    function dirtyFields() {
        return state.fields.filter(isDirty);
    }

    function updateField(field: ConfigField, rawInput?: string) {
        const next = copy(field);
        const clearingOptional =
            (next.kind === 'boolean' ||
                next.kind === 'number' ||
                next.kind === 'text' ||
                next.kind === 'select') &&
            next.optional === true &&
            next.value === null;
        setState((current) => {
            const index = current.fields.findIndex((item) => item.key === next.key);
            if (index >= 0) reconcile(next)(current.fields[index]);
            current.resetKeys[next.key] = clearingOptional;
            if (rawInput !== undefined) current.rawInputs[next.key] = rawInput;
            else if (next.kind !== 'number') delete current.rawInputs[next.key];

            // Keep dependent reasoning level valid when switching models so dirty state matches save.
            if (
                (next.key === 'ai.model' || next.key === 'ai.characterNamesModel') &&
                typeof next.value === 'string'
            ) {
                const reasoningKey =
                    next.key === 'ai.characterNamesModel'
                        ? 'ai.characterNamesReasoningLevel'
                        : 'ai.reasoningLevel';
                const reasoningIndex = current.fields.findIndex(
                    (item) => item.key === reasoningKey,
                );
                const reasoning = reasoningIndex >= 0 ? current.fields[reasoningIndex] : undefined;
                if (reasoning?.kind === 'select' && reasoning.optionsByModel) {
                    const allowed = reasoning.optionsByModel[next.value];
                    if (
                        allowed?.length &&
                        (typeof reasoning.value !== 'string' || !allowed.includes(reasoning.value))
                    ) {
                        reconcile({ ...copy(reasoning), value: 'default' })(
                            current.fields[reasoningIndex],
                        );
                        delete current.resetKeys[reasoningKey];
                    }
                }
            }

            if (clearingOptional) delete current.validation[next.key];
            else applyValidation(current, next);
        });
    }

    function updateRaw(field: ConfigField, value: string) {
        if (field.kind === 'text') {
            if (field.optional && value === '') {
                updateField({ ...field, value: null });
                return;
            }
            updateField({ ...field, value });
            return;
        }
        if (field.kind !== 'number') return;

        let parsed: number | null;
        if (value === '') parsed = null;
        else parsed = Number(value);

        if (value === '' && field.optional) {
            updateField({ ...field, value: null }, value);
            return;
        }

        if (value !== '' && !Number.isFinite(parsed)) {
            setState((current) => {
                current.rawInputs[field.key] = value;
                current.validation[field.key] = 'Enter a valid number.';
            });
            return;
        }

        if (value === '' && !field.optional) {
            setState((current) => {
                current.rawInputs[field.key] = value;
                current.validation[field.key] = 'Enter a number.';
            });
            return;
        }

        if (parsed === null) return;
        updateField({ ...field, value: parsed }, value);
    }

    function inputValue(field: ConfigField) {
        const raw = state.rawInputs[field.key];
        if (raw !== undefined) return raw;
        if (field.kind === 'number') {
            if (field.value === null) return '';
            return String(field.value);
        }
        if (field.kind === 'text') return field.value ?? '';
        return '';
    }

    function setReset(field: ConfigField) {
        setState((current) => {
            current.resetKeys[field.key] = true;
            delete current.rawInputs[field.key];
            delete current.validation[field.key];
        });
    }

    function cancelReset(key: string) {
        setState((current) => {
            delete current.resetKeys[key];
            const index = current.fields.findIndex((item) => item.key === key);
            const field = index >= 0 ? current.fields[index] : undefined;
            const baselineValue = current.baseline[key];
            if (field && field.value === null && baselineValue !== undefined) {
                // SAFETY: current.baseline[key] was captured from the same ConfigField variant on install().
                const restored = { ...copy(field), value: copy(baselineValue) } as ConfigField;
                reconcile(restored)(current.fields[index]);
                applyValidation(current, restored);
            } else if (field) {
                applyValidation(current, copy(field));
            }
        });
    }

    function setErrors(errors: Record<string, string>) {
        setState((current) => {
            for (const [key, error] of Object.entries(errors)) {
                current.validation[key] = error;
            }
        });
    }

    function operationFor(field: ConfigField): ConfigOperation {
        if (state.resetKeys[field.key]) return { key: field.key, reset: true };
        return { key: field.key, value: copy(field.value) };
    }

    return {
        install,
        isDirty,
        dirtyFields,
        updateField,
        updateRaw,
        inputValue,
        setReset,
        cancelReset,
        setErrors,
        operationFor,
        get fields() {
            return state.fields;
        },
        get validation() {
            return state.validation;
        },
        get resetKeys() {
            return new Set(Object.keys(state.resetKeys).filter((key) => state.resetKeys[key]));
        },
    };
}

export type SettingsDraft = ReturnType<typeof createSettingsDraft>;
