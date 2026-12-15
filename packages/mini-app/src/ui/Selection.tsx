import { createSignal, For, Show } from 'solid-js';
import { DialogSheet } from './DialogSheet.tsx';

export function Selection(props: {
    value: string;
    options: string[];
    optionLabels?: Record<string, string>;
    optionDescriptions?: Record<string, string>;
    optional?: boolean;
    disabled?: boolean;
    labelledBy?: string;
    describedBy?: string;
    invalid?: boolean;
    onChange: (value: string) => void;
    onReset?: () => void;
}) {
    const [open, setOpen] = createSignal(false);
    const [search, setSearch] = createSignal('');

    function labelFor(option: string) {
        return props.optionLabels?.[option] ?? option;
    }

    function choose(value: string) {
        if (value === '' && props.onReset) {
            props.onReset();
        } else {
            props.onChange(value);
        }

        setOpen(false);
    }

    return (
        <>
            <button
                class="selection"
                type="button"
                disabled={props.disabled}
                aria-haspopup="dialog"
                aria-labelledby={props.labelledBy}
                aria-describedby={props.describedBy}
                aria-invalid={props.invalid ? 'true' : undefined}
                onClick={() => {
                    setSearch('');
                    setOpen(true);
                }}
            >
                {props.value ? labelFor(props.value) : 'Not set'}
                <span aria-hidden="true">⌄</span>
            </button>
            <DialogSheet open={open()} title="Choose an option" onClose={() => setOpen(false)}>
                <input
                    class="selection-search"
                    type="search"
                    aria-label="Search options"
                    value={search()}
                    onInput={(event) => setSearch(event.currentTarget.value)}
                />
                <div class="selection-options">
                    {props.optional && 'not set'.includes(search().toLowerCase()) && (
                        <button
                            type="button"
                            aria-pressed={props.value === '' ? 'true' : 'false'}
                            onClick={() => choose('')}
                        >
                            Not set
                        </button>
                    )}
                    <For
                        each={props.options.filter((option) =>
                            `${option} ${labelFor(option)} ${props.optionDescriptions?.[option] ?? ''}`
                                .toLowerCase()
                                .includes(search().toLowerCase()),
                        )}
                    >
                        {(option) => (
                            <button
                                type="button"
                                aria-pressed={props.value === option ? 'true' : 'false'}
                                onClick={() => choose(option)}
                            >
                                <span class="selection-option-label">{labelFor(option)}</span>
                                <Show when={props.optionDescriptions?.[option]}>
                                    <span class="selection-option-description">
                                        {props.optionDescriptions?.[option]}
                                    </span>
                                </Show>
                            </button>
                        )}
                    </For>
                </div>
            </DialogSheet>
        </>
    );
}
