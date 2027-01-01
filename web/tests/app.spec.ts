import { expect, type Page, type Route, test } from '@playwright/test';
import type { ConfigResponse } from '../../shared/config-contract.ts';

const TEST_CONTRACT_VERSION = 1;

declare global {
    var __settingsBack: (() => void) | undefined;
    var __settingsMain: (() => void) | undefined;
    var __settingsChrome:
        | {
              confirmClosing: boolean;
              backVisible: boolean;
              main: {
                  text: string;
                  visible: boolean;
                  enabled: boolean;
                  loading: boolean;
              };
          }
        | undefined;
}

const personal = {
    contractVersion: TEST_CONTRACT_VERSION,
    scope: 'personal',
    fields: [
        {
            key: 'ai.businessInstructions',
            kind: 'text',
            value: '',
            maxLength: 4000,
            multiline: true,
            optional: true,
            overridden: false,
            writable: true,
        },
    ],
    scopes: ['personal', 'private', 'global'],
    chats: [{ id: 7, title: 'Test chat', type: 'private', membership: 'member' }],
    isAdmin: true,
} satisfies ConfigResponse;

const toolFields = [
    {
        key: 'shellEnabled',
        kind: 'boolean',
        value: true,
        overridden: false,
        writable: true,
    },
    {
        key: 'javascriptEnabled',
        kind: 'boolean',
        value: false,
        overridden: false,
        writable: true,
    },
] satisfies ConfigResponse['fields'];

const scoped = {
    contractVersion: TEST_CONTRACT_VERSION,
    scope: 'private',
    chatId: 7,
    fields: [
        {
            key: 'ai.prompt',
            kind: 'text',
            multiline: true,
            value: 'Slusha',
            overridden: true,
            writable: true,
            inheritedValue: 'Assistant',
        },
        {
            key: 'ai.model',
            kind: 'select',
            options: ['fast', 'accurate'],
            value: 'fast',
            optional: true,
            inheritedValue: 'accurate',
            overridden: true,
            writable: true,
        },
        ...toolFields,
    ],
    scopes: ['personal', 'private'],
    chats: [{ id: 7, title: 'Test chat', type: 'private', membership: 'member' }],
    isAdmin: true,
} satisfies ConfigResponse;

const globalSettings = {
    ...personal,
    scope: 'global',
    fields: [
        {
            key: 'ai.historyRebuildEvents',
            kind: 'number',
            value: 40,
            inheritedValue: 40,
            min: 0,
            max: 200,
            step: 1,
            overridden: false,
            writable: true,
        },
    ],
} satisfies ConfigResponse;

function harness(page: Page) {
    return page.goto('/tests/harness.html');
}

async function routeConfig(page: Page, response: ConfigResponse = personal) {
    const requests: string[] = [];
    await page.route('**/api/config**', async (route: Route) => {
        if (route.request().method() === 'PUT') {
            // SAFETY: this route only receives the app's JSON update requests.
            const body = route.request().postDataJSON() as {
                operations?: Array<{
                    key: string;
                    reset?: boolean;
                    value?: unknown;
                }>;
            };
            const fields = response.fields.map((field) => {
                const operation = body.operations?.find((item) => item.key === field.key);
                if (!operation) return field;
                if (operation.reset) {
                    return {
                        ...field,
                        value: field.inheritedValue ?? field.value,
                        overridden: false,
                    };
                }
                return { ...field, value: operation.value };
            });
            await route.fulfill({ json: { ...response, fields } });
            return;
        }
        requests.push(route.request().url());
        const url = new URL(route.request().url());
        if (url.searchParams.get('scope') === 'private') {
            await route.fulfill({
                json: { ...scoped, scopes: response.scopes, isAdmin: response.isAdmin },
            });
            return;
        }
        await route.fulfill({ json: response });
    });
    return requests;
}

function nativeBack(page: Page) {
    return page.evaluate(() => globalThis.__settingsBack?.());
}

function nativeMain(page: Page) {
    return page.evaluate(() => globalThis.__settingsMain?.());
}

test('launch loads the backend default and primes its canonical cache', async ({ page }) => {
    const requests = await routeConfig(page);
    await harness(page);
    await expect(page.getByRole('heading', { name: 'Slusha Settings' })).toBeVisible();
    expect(new URL(requests[0]).search).toBe('');
    expect(new URL(page.url()).searchParams.get('scope')).toBe('personal');
    expect(requests).toHaveLength(1);
});

test('a regular user opens their private chat settings without a picker', async ({ page }) => {
    await routeConfig(page, { ...personal, scopes: ['personal', 'private'], isAdmin: false });
    await harness(page);
    await expect(page.getByRole('button', { name: 'Show admin settings' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Private chat settings' }).click();
    await expect(page).toHaveURL(/scope=private&chatId=7$/);
    await expect(page.getByRole('heading', { name: 'Test chat' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Tools' })).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('chat picker orders and describes costs only while admin settings are shown', async ({
    page,
}) => {
    const chats: ConfigResponse['chats'] = [
        {
            id: 1,
            title: 'No cost',
            type: 'group',
            membership: 'member',
            usage: { costUsd: null, lastActiveAt: null },
        },
        {
            id: 2,
            title: 'Zero',
            type: 'group',
            membership: 'member',
            usage: { costUsd: 0, lastActiveAt: null },
        },
        {
            id: 3,
            title: 'Small older',
            type: 'group',
            membership: 'member',
            usage: { costUsd: 0.001, lastActiveAt: '2026-01-01T00:00:00Z' },
        },
        {
            id: 4,
            title: 'Small newer',
            type: 'group',
            membership: 'member',
            usage: { costUsd: 0.001, lastActiveAt: '2026-01-02T00:00:00Z' },
        },
        {
            id: 5,
            title: 'Largest',
            type: 'group',
            membership: 'not-member',
            usage: { costUsd: 2, lastActiveAt: null },
        },
        {
            id: 6,
            title: 'Small tied',
            type: 'group',
            membership: 'member',
            usage: { costUsd: 0.001, lastActiveAt: '2026-01-01T00:00:00Z' },
        },
    ];

    await routeConfig(page, { ...personal, scopes: ['personal', 'group'], chats });
    await harness(page);
    await page.getByRole('button', { name: 'Group Chats Options' }).click();
    const dialog = page.getByRole('dialog');
    const rows = dialog.locator('.chat-picker button');
    await expect(dialog.getByText('Estimated model cost this week (UTC)')).toBeVisible();
    await expect(rows.locator('.chat-picker-name')).toHaveText([
        'Largest',
        'Small newer',
        'Small older',
        'Small tied',
        'Zero',
        'No cost',
    ]);
    await expect(dialog.getByRole('button', { name: 'Small newer' })).toHaveAccessibleDescription(
        /Less than 0.01 US dollars/,
    );
    await expect(dialog.getByRole('button', { name: 'Zero' })).toHaveAccessibleDescription(
        /0.00 US dollars/,
    );
    await expect(dialog.getByRole('button', { name: 'No cost' })).toHaveAccessibleDescription(
        /No recorded cost/,
    );
    await expect(dialog.getByRole('button', { name: 'Largest' })).toHaveAccessibleDescription(
        /Not a member/,
    );
    await dialog.getByPlaceholder('Search').fill('Small');
    await expect(rows).toHaveCount(3);

    await nativeBack(page);
    await page.getByRole('button', { name: 'Show admin settings' }).click();
    await page.getByRole('button', { name: 'Group Chats Options' }).click();
    await expect(rows.locator('.chat-picker-name')).toHaveText([
        'No cost',
        'Zero',
        'Small older',
        'Small newer',
        'Small tied',
    ]);
    await expect(dialog.locator('.chat-picker-cost, .chat-picker-cost-label')).toHaveCount(0);
});

test('an admin can hide admin-only settings without reloading or losing the draft', async ({
    page,
}) => {
    const requests = await routeConfig(page, {
        ...personal,
        fields: [...personal.fields, scoped.fields[0], scoped.fields[1]],
    });
    await harness(page);
    const toggle = page.getByRole('button', { name: 'Show admin settings' });
    const model = page.getByRole('button', { name: 'Model', exact: true });
    const prompts = page.getByRole('button', { name: 'Prompts', exact: true });
    const globalSettings = page.getByRole('button', { name: 'Global Settings' });
    const about = page.getByRole('textbox', { name: 'Secretary instructions' });

    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(model).toBeVisible();
    await expect(prompts).toBeVisible();
    await expect(globalSettings).toBeVisible();

    await about.fill('Keep this draft');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(model).toHaveCount(0);
    await expect(prompts).toHaveCount(0);
    await expect(globalSettings).toHaveCount(0);
    await expect(about).toHaveValue('Keep this draft');
    expect(requests).toHaveLength(1);

    await about.fill('');
    await page.getByRole('button', { name: 'Private chat settings' }).click();
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.getByRole('heading', { name: 'Test chat' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Model and generation' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Tools' })).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await nativeBack(page);
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(model).toBeVisible();
    await expect(prompts).toBeVisible();
    await expect(globalSettings).toBeVisible();
});

test('a regular user can save and clear secretary instructions', async ({ page }) => {
    const instructions = {
        key: 'ai.businessInstructions',
        kind: 'text',
        value: '',
        optional: true,
        multiline: true,
        maxLength: 4000,
        overridden: false,
        writable: true,
    } as const;
    const operations: unknown[] = [];
    let response: ConfigResponse = {
        ...personal,
        scopes: ['personal', 'private'],
        isAdmin: false,
        fields: [instructions],
    };
    await page.route('**/api/config**', async (route) => {
        if (route.request().method() === 'PUT') {
            const body = route.request().postDataJSON();
            operations.push(body);
            response = {
                ...response,
                fields: response.fields.map((field) =>
                    field.key === instructions.key
                        ? {
                              ...instructions,
                              value: body.operations[0].reset ? '' : body.operations[0].value,
                              overridden: !body.operations[0].reset,
                          }
                        : field,
                ),
            };
        }
        await route.fulfill({ json: response });
    });

    await harness(page);
    const editor = page.getByRole('textbox', { name: 'Secretary instructions' });
    await expect(editor).toHaveAccessibleDescription(
        'Applies only to Telegram Business chats. For example, ask Slusha to flag suspected scams.',
    );
    await expect(editor).toHaveAttribute('maxlength', '4000');
    await editor.fill('Flag suspected scams.');
    await nativeMain(page);
    await expect.poll(() => operations.length).toBe(1);
    expect(operations[0]).toEqual({
        scope: 'personal',
        operations: [{ key: 'ai.businessInstructions', value: 'Flag suspected scams.' }],
    });
    await expect(editor).toHaveValue('Flag suspected scams.');
    await editor.fill('');
    await nativeMain(page);
    await expect.poll(() => operations.length).toBe(2);
    expect(operations[1]).toEqual({
        scope: 'personal',
        operations: [{ key: 'ai.businessInstructions', reset: true }],
    });
    await expect(editor).toHaveValue('');
});

test('selection filters options and exposes the active choice', async ({ page }) => {
    await routeConfig(page, { ...personal, fields: [scoped.fields[1]] });
    await harness(page);
    await page.getByRole('button', { name: 'Model', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: 'fast' })).toHaveAttribute(
        'aria-pressed',
        'true',
    );
    await dialog.getByRole('searchbox', { name: 'Search options' }).fill('accur');
    await expect(dialog.getByRole('button', { name: 'fast' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'accurate' }).click();
    await expect(page.getByRole('button', { name: 'Model', exact: true })).toContainText(
        'accurate',
    );
});

test('model prices stay beside their names without overlapping the next row on a narrow screen', async ({
    page,
}) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const longLabel = 'muse-spark-1.2-contributor 🖼 🎬 — Trains on request data';
    await routeConfig(page, {
        ...personal,
        fields: [
            ...personal.fields,
            {
                key: 'ai.model',
                kind: 'select',
                options: ['muse', 'deepseek'],
                optionLabels: { muse: longLabel, deepseek: 'deepseek-v4.1-flash 🖼' },
                optionDescriptions: { muse: '$0.1 / $0.2', deepseek: '$0.15 / $0.6' },
                value: 'deepseek',
                overridden: false,
                writable: true,
            },
        ],
    });
    await harness(page);
    await page.getByRole('button', { name: 'Model', exact: true }).click();
    const sheet = page.getByRole('dialog');
    const first = sheet.getByRole('button', { name: /muse-spark/ });
    const label = await first.getByText(longLabel).boundingBox();
    const price = await first.getByText('$0.1 / $0.2', { exact: true }).boundingBox();
    const next = await sheet.getByRole('button', { name: /deepseek-v4/ }).boundingBox();
    if (!label || !price || !next) throw new Error('Missing visible model rows');
    expect(label.x + label.width).toBeLessThan(price.x);
    expect(label.y + label.height).toBeLessThanOrEqual(next.y);
    expect(price.y + price.height).toBeLessThanOrEqual(next.y);
    expect(price.x + price.width).toBeLessThanOrEqual(320);
});

test('regular users do not see prompts, model, reasoning, or shell controls', async ({ page }) => {
    await routeConfig(page, {
        ...personal,
        isAdmin: false,
        scopes: ['personal', 'private'],
    });
    await harness(page);
    await expect(page.getByRole('textbox', { name: 'Secretary instructions' })).toBeVisible();
    for (const name of [
        'Model',
        'Character name model',
        'Reasoning level',
        'Character name reasoning level',
    ]) {
        await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    await expect(page.getByText('Allow shell execution', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Admin only', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Prompts', exact: true })).toHaveCount(0);

    await page.evaluate(() => {
        history.pushState({}, '', '/section/prompts/editor/ai.prompt?scope=personal');
        dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page.getByText('These settings are hidden in the regular view.')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Character' })).toHaveCount(0);
});

test('global settings show a single Admin only badge in the section heading', async ({ page }) => {
    await routeConfig(page);
    const global: ConfigResponse = {
        ...personal,
        scope: 'global',
        fields: toolFields,
    };
    await page.route('**/api/config?scope=global', (route) => route.fulfill({ json: global }));

    await harness(page);
    await page.getByRole('button', { name: 'Global Settings' }).click();
    await page.getByRole('button', { name: 'Tools' }).click();
    await expect(page.getByRole('checkbox', { name: 'Allow shell execution' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Allow JavaScript execution' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Tools Admin only' })).toBeVisible();
    await expect(page.getByText('Admin only', { exact: true })).toHaveCount(1);
});

test('global skills can be saved and reset to bundled defaults', async ({ page }) => {
    await routeConfig(page);
    let global: ConfigResponse = {
        ...personal,
        scope: 'global',
        fields: [
            {
                key: 'skills.about-slusha.description',
                kind: 'text',
                value: 'Bundled description',
                inheritedValue: 'Bundled description',
                maxLength: 200,
                multiline: false,
                overridden: false,
                writable: true,
            },
            {
                key: 'skills.about-slusha.body',
                kind: 'text',
                value: '# Bundled',
                inheritedValue: '# Bundled',
                maxLength: 4000,
                multiline: true,
                overridden: false,
                writable: true,
            },
            {
                key: 'skills.another-skill.description',
                kind: 'text',
                value: 'Another',
                inheritedValue: 'Another',
                maxLength: 200,
                multiline: false,
                overridden: false,
                writable: true,
            },
        ],
    };

    const operations: unknown[] = [];
    await page.route('**/api/config**', async (route) => {
        if (
            route.request().method() !== 'PUT' &&
            new URL(route.request().url()).searchParams.get('scope') !== 'global'
        ) {
            await route.fallback();
            return;
        }
        if (route.request().method() === 'PUT') {
            // SAFETY: this route receives the app's config update requests.
            const body = route.request().postDataJSON() as {
                operations: Array<{ key: string; value: string; reset?: boolean }>;
            };
            operations.push(body.operations);
            global = {
                ...global,
                fields: global.fields.map((field) => {
                    const operation = body.operations.find((item) => item.key === field.key);
                    if (!operation || field.kind !== 'text') return field;
                    const bundled =
                        typeof field.inheritedValue === 'string' ? field.inheritedValue : null;
                    return {
                        ...field,
                        value: operation.reset ? bundled : operation.value,
                        overridden: !operation.reset,
                    };
                }),
            };
        }
        await route.fulfill({ json: global });
    });

    await harness(page);
    await page.getByRole('button', { name: 'Global Settings' }).click();
    await page.getByRole('button', { name: 'Skills', exact: true }).click();
    const description = page.getByRole('textbox', { name: 'about-slusha: Description' });
    const markdown = page.getByRole('textbox', { name: 'about-slusha: Markdown' });
    await expect(page.getByRole('textbox', { name: 'another-skill: Description' })).toBeVisible();
    await description.fill('Custom description');
    await markdown.fill('# Custom\nInstructions');
    await nativeMain(page);
    await expect(page.getByLabel('Revert about-slusha: Markdown to default')).toBeVisible();
    expect(operations[0]).toEqual(
        expect.arrayContaining([
            { key: 'skills.about-slusha.description', value: 'Custom description' },
            { key: 'skills.about-slusha.body', value: '# Custom\nInstructions' },
        ]),
    );

    await page.getByLabel('Revert about-slusha: Markdown to default').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('# Bundled');
    await dialog.getByRole('button', { name: 'Revert', exact: true }).click();
    await nativeMain(page);
    await expect(markdown).toHaveValue('# Bundled');
    await expect(description).toHaveValue('Custom description');
    expect(operations[1]).toEqual([{ key: 'skills.about-slusha.body', reset: true }]);
});

test('an admin can choose and reset their personal model', async ({ page }) => {
    const model = {
        key: 'ai.model',
        kind: 'select',
        options: ['fast', 'accurate'],
        value: 'fast',
        inheritedValue: 'fast',
        overridden: false,
        writable: true,
    } as const;
    const operations: unknown[] = [];
    let response: ConfigResponse = {
        ...personal,
        fields: [...personal.fields, { ...model, options: [...model.options] }],
    };
    await page.route('**/api/config**', async (route) => {
        if (route.request().method() === 'PUT') {
            const body = route.request().postDataJSON();
            operations.push(body);
            if (operations.length === 1) {
                response = {
                    ...personal,
                    fields: [
                        ...personal.fields,
                        {
                            ...model,
                            options: [...model.options],
                            value: 'accurate',
                            overridden: true,
                        },
                    ],
                };
            } else {
                response = {
                    ...personal,
                    fields: [...personal.fields, { ...model, options: [...model.options] }],
                };
            }
        }
        await route.fulfill({ json: response });
    });

    await harness(page);
    const selection = page.getByRole('button', { name: 'Model' });
    await expect(
        page.locator('.editor-label').filter({ hasText: 'Model' }).getByText('Admin only'),
    ).toBeVisible();
    await expect(selection).toContainText('fast');
    await selection.click();
    await page.getByRole('button', { name: 'accurate', exact: true }).click();
    await expect(selection).toContainText('accurate');
    const toggle = page.getByRole('button', { name: 'Show admin settings' });
    await expect(toggle).toBeDisabled();
    await nativeMain(page);
    await expect(toggle).toBeEnabled();
    await expect(page.getByLabel('Revert model to default')).toBeVisible();
    expect(operations[0]).toEqual({
        scope: 'personal',
        operations: [{ key: 'ai.model', value: 'accurate' }],
    });

    await page.getByLabel('Revert model to default').click();
    await page.getByRole('button', { name: 'Revert', exact: true }).click();
    await nativeMain(page);
    await expect(selection).toContainText('fast');
    expect(operations[1]).toEqual({
        scope: 'personal',
        operations: [{ key: 'ai.model', reset: true }],
    });
});

for (const scope of ['personal', 'private'] as const) {
    test(`character name model saves and resets in ${scope} scope`, async ({ page }) => {
        const operations: unknown[] = [];
        const fields: ConfigResponse['fields'] = [
            {
                key: 'ai.model',
                kind: 'select',
                options: ['fast', 'accurate'],
                value: 'fast',
                inheritedValue: 'fast',
                overridden: false,
                writable: true,
            },
            {
                key: 'ai.characterNamesModel',
                kind: 'select',
                options: ['fast', 'accurate'],
                value: 'fast',
                inheritedValue: 'fast',
                overridden: false,
                writable: true,
            },
        ];
        let response: ConfigResponse = { ...personal, scope, fields };
        if (scope === 'private') response = { ...response, chatId: 7 };
        await page.route('**/api/config**', async (route) => {
            if (route.request().method() === 'PUT') {
                const body = route.request().postDataJSON();
                operations.push(body);
                const operation = body.operations[0];
                response = {
                    ...response,
                    fields: response.fields.map((field) => {
                        if (field.key !== operation.key || field.kind !== 'select') return field;
                        if (operation.reset) return { ...field, value: 'fast', overridden: false };
                        return { ...field, value: operation.value, overridden: true };
                    }),
                };
            }
            await route.fulfill({ json: response });
        });
        if (scope === 'private') {
            await page.goto('/tests/harness.html?scope=private&chatId=7');
            await page.getByRole('button', { name: 'Model and generation' }).click();
        } else {
            await harness(page);
        }

        const selection = page.getByRole('button', { name: 'Character name model' });
        const model = page.getByRole('button', { name: 'Model', exact: true });
        await expect(selection).toContainText('fast');
        await selection.click();
        await page.getByRole('button', { name: 'accurate', exact: true }).click();
        await nativeMain(page);
        const reset = page.getByLabel('Revert Character name model to default');
        await expect(reset).toBeVisible();
        await expect(model).toContainText('fast');
        const saved = { scope, operations: [{ key: 'ai.characterNamesModel', value: 'accurate' }] };
        if (scope === 'private') expect(operations[0]).toEqual({ ...saved, chatId: 7 });
        else expect(operations[0]).toEqual(saved);

        await reset.click();
        await page.getByRole('button', { name: 'Revert', exact: true }).click();
        await nativeMain(page);
        await expect(selection).toContainText('fast');
        await expect(reset).toHaveCount(0);
        await expect(model).toContainText('fast');
        const resetOperation = {
            scope,
            operations: [{ key: 'ai.characterNamesModel', reset: true }],
        };
        if (scope === 'private') expect(operations[1]).toEqual({ ...resetOperation, chatId: 7 });
        else expect(operations[1]).toEqual(resetOperation);
    });
}

test('typing in an editor keeps focus and saves the canonical response without GET', async ({
    page,
}) => {
    const requests = await routeConfig(page, globalSettings);
    await page.goto('/tests/harness.html?scope=global');
    await page.getByRole('button', { name: 'Context and media' }).click();
    const input = page.getByLabel('Events to keep when rebuilding context');
    await input.click();
    await input.fill('');
    await input.pressSequentially('12');
    await expect(input).toBeFocused();
    await expect
        .poll(() => page.evaluate(() => globalThis.__settingsChrome?.main.enabled))
        .toBe(true);
    const save = page.waitForRequest(
        (request) => request.url().includes('/api/config') && request.method() === 'PUT',
    );
    await nativeMain(page);
    expect((await save).postDataJSON()).toEqual({
        scope: 'global',
        operations: [{ key: 'ai.historyRebuildEvents', value: 12 }],
    });
    await expect(input).toHaveValue('12');
    expect(requests).toHaveLength(1);
});

test('reset can be cancelled or saved and an editor is read-only while saving', async ({
    page,
}) => {
    let resolveSave: (() => void) | undefined;
    await page.route('**/api/config**', async (route) => {
        if (route.request().method() === 'PUT') {
            await new Promise<void>((resolve) => (resolveSave = resolve));
            await route.fulfill({ json: scoped });
            return;
        }
        await route.fulfill({ json: scoped });
    });
    await page.goto('/tests/harness.html?scope=private&chatId=7');
    await page.getByRole('button', { name: 'Prompts' }).click();
    await page.getByLabel('Revert Character to default').click();
    await expect(page.getByRole('dialog')).toContainText('Assistant');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('textbox', { name: 'Character' })).toHaveValue('Slusha');
    await page.getByLabel('Revert Character to default').click();
    await page.getByRole('button', { name: 'Revert', exact: true }).click();
    await nativeMain(page);
    await expect(page.getByRole('textbox', { name: 'Character' })).toBeDisabled();
    resolveSave?.();
    await expect(page.getByRole('textbox', { name: 'Character' })).toBeEnabled();
    await nativeBack(page);
    await page.getByRole('button', { name: 'Model and generation' }).click();
    await page.locator('button.selection').click();
    await page.getByRole('button', { name: 'Not set' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('body')).toHaveCSS('overflow', 'visible');
    await page.locator('button.selection').click();
    await page.getByRole('button', { name: 'Not set' }).click();
    await page.getByRole('button', { name: 'Revert', exact: true }).click();
    await page.getByRole('button', { name: 'Keep override' }).click();
    await expect(page.locator('body')).toHaveCSS('overflow', 'visible');
});

test('long model names do not create horizontal scrolling', async ({ page }) => {
    const longModel = 'provider/' + 'unbroken-model-name'.repeat(20);
    await routeConfig(page, {
        ...scoped,
        fields: [
            ...scoped.fields.map((field) => {
                if (field.key !== 'ai.model' || field.kind !== 'select') {
                    return field;
                }
                return { ...field, value: longModel, options: [longModel] };
            }),
            {
                key: 'shellEnabled',
                kind: 'boolean',
                value: true,
                overridden: false,
                writable: true,
            },
        ],
    });
    await page.goto('/tests/harness.html?scope=private&chatId=7');
    await page.getByRole('button', { name: 'Model and generation' }).click();

    await expect
        .poll(() =>
            page.evaluate(
                () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
            ),
        )
        .toBe(true);

    await page.locator('button.selection').click();
    await expect
        .poll(() =>
            page.evaluate(
                () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
            ),
        )
        .toBe(true);
});

test('Telegram and browser Back share history and guard unsaved scope changes', async ({
    page,
}) => {
    const requests = await routeConfig(page, personal);
    await page.goto('/tests/harness.html?scope=personal');
    await page.getByRole('button', { name: 'Private Chats Options' }).click();
    await page.getByRole('button', { name: 'Test chat', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Test chat' })).toBeVisible();
    await page.getByRole('button', { name: 'Prompts' }).click();
    await page.getByRole('textbox', { name: 'Character' }).fill('draft');
    await nativeBack(page);
    await expect(page.getByRole('heading', { name: 'Test chat' })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('button', { name: /Discard changes/ })).toBeVisible();
    await page.getByRole('button', { name: 'Stay' }).click();
    await nativeBack(page);
    await expect(page.getByRole('button', { name: /Discard changes/ })).toBeVisible();
    await page.getByRole('button', { name: /Discard changes/ }).click();
    await expect(page.getByRole('heading', { name: 'Slusha Settings' })).toBeVisible();
    expect(requests.length).toBeGreaterThanOrEqual(1);
});

test('Back from a directly opened scope replaces the entry with personal settings', async ({
    page,
}) => {
    await routeConfig(page);
    await page.goto('/tests/harness.html?scope=private&chatId=7');
    await expect(page.getByRole('heading', { name: 'Test chat' })).toBeVisible();
    const historyLength = await page.evaluate(() => history.length);
    await nativeBack(page);
    await expect(page.getByRole('heading', { name: 'Slusha Settings' })).toBeVisible();
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
});

test('cached revisit restores the draft without a fresh request', async ({ page }) => {
    const requests = await routeConfig(page, globalSettings);
    await page.goto('/tests/harness.html?scope=global');
    await page.getByRole('button', { name: 'Context and media' }).click();
    const input = page.getByLabel('Events to keep when rebuilding context');
    await input.fill('9');
    await nativeBack(page);
    await page.getByRole('button', { name: 'Context and media' }).click();
    await expect(page.getByLabel('Events to keep when rebuilding context')).toHaveValue('9');
    expect(requests).toHaveLength(1);
});

test('invalid numeric input remains visible across local routes and blocks save', async ({
    page,
}) => {
    await routeConfig(page, globalSettings);
    await page.goto('/tests/harness.html?scope=global');
    await page.getByRole('button', { name: 'Context and media' }).click();
    const input = page.getByLabel('Events to keep when rebuilding context');
    await input.fill('not-a-number');
    await nativeBack(page);
    await page.getByRole('button', { name: 'Context and media' }).click();
    await expect(page.getByLabel('Events to keep when rebuilding context')).toHaveValue(
        'not-a-number',
    );
    await expect
        .poll(() => page.evaluate(() => globalThis.__settingsChrome?.main.enabled))
        .toBe(false);
    await input.fill('4');
    await expect
        .poll(() => page.evaluate(() => globalThis.__settingsChrome?.main.enabled))
        .toBe(true);
});

test('a failed save preserves the draft and exposes a retry', async ({ page }) => {
    let saves = 0;
    await page.route('**/api/config**', async (route: Route) => {
        if (route.request().method() === 'PUT') {
            saves += 1;
            if (saves === 1) {
                await route.fulfill({
                    status: 500,
                    contentType: 'text/plain',
                    body: 'temporary failure',
                });
                return;
            }
            await route.fulfill({ json: globalSettings });
            return;
        }
        await route.fulfill({ json: globalSettings });
    });
    await page.goto('/tests/harness.html?scope=global');
    await page.getByRole('button', { name: 'Context and media' }).click();
    const input = page.getByLabel('Events to keep when rebuilding context');
    await input.fill('8');
    await nativeMain(page);
    await expect(input).toHaveValue('8');
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect.poll(() => saves).toBe(2);
    await expect(input).toHaveValue('40');
});

test('a mismatched contract response preserves the draft and shows an error', async ({ page }) => {
    let saves = 0;
    await page.route('**/api/config**', async (route: Route) => {
        if (route.request().method() === 'PUT') {
            saves += 1;
            await route.fulfill({
                json: {
                    ...globalSettings,
                    contractVersion: TEST_CONTRACT_VERSION + 1,
                },
            });
            return;
        }
        await route.fulfill({ json: globalSettings });
    });
    await page.goto('/tests/harness.html?scope=global');
    await page.getByRole('button', { name: 'Context and media' }).click();
    const input = page.getByLabel('Events to keep when rebuilding context');
    await input.fill('8');
    await nativeMain(page);
    await expect(
        page.getByText('The settings response does not match this app. Please reload or retry.'),
    ).toBeVisible();
    await expect(input).toHaveValue('8');
    expect(saves).toBe(1);
});

test('native modal back works and browser scope navigation is blocked during save', async ({
    page,
}) => {
    let resolveSave: (() => void) | undefined;
    await page.route('**/api/config**', async (route: Route) => {
        if (route.request().method() === 'PUT') {
            await new Promise<void>((resolve) => (resolveSave = resolve));
            await route.fulfill({ json: scoped });
            return;
        }
        const url = new URL(route.request().url());
        if (url.searchParams.get('scope') === 'private') {
            await route.fulfill({ json: scoped });
            return;
        }
        await route.fulfill({ json: personal });
    });
    await page.goto('/tests/harness.html?scope=personal');
    await page.getByRole('button', { name: 'Private Chats Options' }).click();
    await expect
        .poll(() => page.evaluate(() => globalThis.__settingsChrome?.backVisible))
        .toBe(true);
    await nativeBack(page);
    await expect(page.getByRole('button', { name: 'Test chat', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Private Chats Options' }).click();
    await page.getByRole('button', { name: 'Test chat', exact: true }).click();
    await page.getByRole('button', { name: 'Prompts' }).click();
    const input = page.getByRole('textbox', { name: 'Character' });
    await input.fill('8');
    await nativeMain(page);
    await expect(input).toBeDisabled();
    await page.evaluate(() => {
        history.pushState({}, '', '/?scope=personal');
        dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page).toHaveURL(/scope=private/);
    await expect(page.getByRole('heading', { name: 'Prompts' })).toBeVisible();
    resolveSave?.();
    await expect(input).toBeEnabled();
});

test('media model selectors show supported models and save changes', async ({ page }) => {
    const savedOperations: unknown[] = [];
    const visionConfig: ConfigResponse = {
        ...personal,
        fields: [
            {
                key: 'ai.model',
                kind: 'select',
                options: ['text-only', 'vision-fast', 'vision-pro'],
                optionLabels: {
                    'text-only': 'text-only',
                    'vision-fast': 'vision-fast 🖼',
                    'vision-pro': 'vision-pro 🖼',
                },
                value: 'text-only',
                overridden: false,
                writable: true,
            },
            {
                key: 'ai.transcriptionModel',
                kind: 'select',
                options: ['mimo-v2.6-flash', 'voice-pro'],
                value: 'mimo-v2.6-flash',
                overridden: false,
                writable: true,
            },
            {
                key: 'ai.stickerDescriptionModel',
                kind: 'select',
                options: ['vision-fast', 'vision-pro'],
                optionLabels: {
                    'vision-fast': 'vision-fast 🖼',
                    'vision-pro': 'vision-pro 🖼',
                },
                value: 'vision-fast',
                overridden: false,
                writable: true,
            },
        ],
    };

    await page.route('**/api/config**', async (route: Route) => {
        if (route.request().method() === 'PUT') {
            // SAFETY: this route only receives the app's JSON update requests.
            const body = route.request().postDataJSON() as { operations?: unknown[] };
            savedOperations.push(...(body.operations ?? []));
            const updatedFields = visionConfig.fields.map((field) =>
                field.key === 'ai.transcriptionModel'
                    ? { ...field, value: 'voice-pro', overridden: true }
                    : field.key === 'ai.stickerDescriptionModel'
                      ? { ...field, value: 'vision-pro', overridden: true }
                      : field,
            );
            await route.fulfill({ json: { ...visionConfig, fields: updatedFields } });
            return;
        }
        await route.fulfill({ json: visionConfig });
    });

    await harness(page);
    await expect(page.getByText(/unless the chat model accepts audio directly/)).toBeVisible();
    await page.getByRole('button', { name: 'Transcription model' }).click();
    await expect(page.getByRole('button', { name: 'text-only' })).toHaveCount(0);
    await page.getByRole('button', { name: 'voice-pro' }).click();
    const picker = page.getByRole('button', { name: 'Sticker description model' });
    await expect(picker).toContainText('vision-fast 🖼');
    await picker.click();

    await expect(page.getByRole('button', { name: 'vision-fast 🖼' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'vision-pro 🖼' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'text-only' })).toHaveCount(0);

    await page.getByRole('button', { name: 'vision-pro 🖼' }).click();
    await nativeMain(page);
    await expect
        .poll(() => savedOperations)
        .toEqual([
            { key: 'ai.transcriptionModel', value: 'voice-pro' },
            { key: 'ai.stickerDescriptionModel', value: 'vision-pro' },
        ]);
});
