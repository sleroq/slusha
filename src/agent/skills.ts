import { defineExtension, defineTool, section } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { z } from 'zod';
import { skillSettingKey, type SkillSettingKey } from '../../shared/config-contract';

export const skillParts = ['description', 'body'] as const;
export const skillLength = { description: 1024, body: 16000 };
export const skillText = {
    description: z
        .string()
        .max(skillLength.description)
        .trim()
        .regex(/^[^\r\n]+$/),
    body: z
        .string()
        .max(skillLength.body)
        .refine((value) => value.trim().length > 0),
};
const skillMetadata = z.object({
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    description: skillText.description,
});
type Skill = z.infer<typeof skillMetadata> & { body: string };

export type SkillSource = {
    bundled: readonly Skill[];
    readOverrides?: (keys: readonly SkillSettingKey[]) => Promise<ReadonlyMap<string, string>>;
};

export async function loadBundledSkills(): Promise<readonly Skill[]> {
    const cwd = `${import.meta.dir}/skills`;
    const paths = Array.from(new Bun.Glob('*/SKILL.md').scanSync({ cwd })).sort();
    const skills = new Map<string, Skill>();
    for (const path of paths) {
        const markdown = await Bun.file(`${cwd}/${path}`).text();
        const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(markdown);
        if (!match) throw new Error(`Missing skill frontmatter: ${path}`);
        const metadata = skillMetadata.parse(Bun.YAML.parse(match[1]));
        const body = skillText.body.parse(match[2].trim());
        if (skills.has(metadata.name)) throw new Error(`Duplicate skill: ${metadata.name}`);
        skills.set(metadata.name, { ...metadata, body });
    }
    return [...skills.values()];
}

export function createSkillsExtension({ bundled, readOverrides }: SkillSource) {
    const skills = new Map(bundled.map((skill) => [skill.name, skill]));
    const descriptionKeys = bundled.map(({ name }) => skillSettingKey(name, 'description'));

    return defineExtension({
        name: 'slusha-skills',
        sections: [
            section('skills', async () => {
                if (skills.size === 0) return undefined;
                const overrides = await readOverrides?.(descriptionKeys);
                const catalog = bundled
                    .map(
                        ({ name, description }) =>
                            `- ${name}: ${overrides?.get(skillSettingKey(name, 'description')) ?? description}`,
                    )
                    .join('\n');
                return `Available skills:\n${catalog}\n\nLoad a skill only when the current request matches its description. In Codemode, use \`return await tools.load_skill({ name: "skill-name" })\` to read it before answering.`;
            }),
        ],
        tools: [
            defineTool({
                name: 'load_skill',
                description: 'Load a skill by its exact name from the skills list.',
                callers: ['tools'],
                parameters: obj({ name: str() }),
                replay: 'safe',
                async execute({ name }) {
                    const skill = skills.get(name);
                    if (!skill) throw new Error('Unknown skill name');
                    const key = skillSettingKey(name, 'body');
                    const overrides = await readOverrides?.([key]);
                    return { output: [{ type: 'text', text: overrides?.get(key) ?? skill.body }] };
                },
            }),
        ],
    });
}
