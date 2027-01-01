import type { AgentImage } from '../agent';
import type { Transcribe } from '../agent/transcribe';
import type { Settings } from '../settings';
import type { createTelegramPreviews } from '../telegram/previews';
import { isBusinessChatId } from './business';
import { messageRef, type storedMessage } from './events';

const maxVoices = 5;
const maxTranscripts = 128;
type Message = ReturnType<typeof storedMessage.parse>;
type Voice = NonNullable<Message['voice']>;

export function createVoices({
    previews,
    settings,
    transcribe,
}: {
    previews: ReturnType<typeof createTelegramPreviews>;
    settings: Settings;
    transcribe?: Transcribe;
}) {
    // Share in-flight work across topics, but never retain audio or failed attempts.
    const transcripts = new Map<string, Promise<string | undefined>>();

    return function forTurn(
        chatId: number,
        userId: number,
        effective: Awaited<ReturnType<Settings['resolve']>>,
    ) {
        const native = settings.audioModels.includes(effective.model);
        const seen = new Set<string>();
        const deadline = Date.now() + 20_000;
        const business = isBusinessChatId(chatId);
        let attempted = false;

        async function transcript(voice: Voice) {
            const model = effective['ai.transcriptionModel'];
            if (!transcribe || !model) return undefined;
            const key = JSON.stringify([chatId, voice.file_id, model]);
            const existing = !business && transcripts.get(key);
            if (existing) return existing;
            const pending = previews
                .voice(voice)
                .then(async (audio) => {
                    if (!audio || Date.now() >= deadline) return undefined;
                    attempted = true;
                    const text = await transcribe({ model, audio, chatId, userId });
                    return text?.trim() || undefined;
                })
                .catch(() => undefined);
            if (business) return pending;
            if (transcripts.size >= maxTranscripts)
                transcripts.delete(transcripts.keys().next().value!);
            transcripts.set(key, pending);
            const result = await pending;
            if (!result && transcripts.get(key) === pending) transcripts.delete(key);
            return result;
        }

        // Called current first, then newest history first. Failed downloads also spend a slot.
        async function load(message: Message, reply: Message | undefined, slots: number) {
            const audio: AgentImage[] = [];
            let text = '';
            // Business reply snapshots can outlive the deleted source event.
            for (const source of business ? [message] : [message, reply]) {
                if (
                    Date.now() >= deadline ||
                    seen.size >= maxVoices ||
                    (native && audio.length >= slots)
                )
                    break;
                if (!source?.voice || seen.has(source.voice.file_id)) continue;
                const { voice } = source;
                seen.add(voice.file_id);
                const ref = messageRef(source.message_id);
                if (native) {
                    const clip = await previews.voice(voice);
                    if (clip) {
                        audio.push(clip);
                        text += `\n[Telegram voice ${ref}: audio ${audio.length}]`;
                        continue;
                    }
                } else {
                    const value = await transcript(voice);
                    if (value) {
                        text += `\n[Telegram voice transcript ${ref}] ${JSON.stringify(value)}`;
                        continue;
                    }
                }
                text += `\n[Telegram voice ${ref} unavailable.]`;
            }
            return { text, audio };
        }
        return {
            load,
            get transcriptionAttempted() {
                return attempted;
            },
        };
    };
}
export type TurnVoices = ReturnType<ReturnType<typeof createVoices>>;
