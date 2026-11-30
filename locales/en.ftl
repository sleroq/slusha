admin-only = Only chat administrators can do this.
settings-button = Settings
optout-done = You are opted out in this chat.
optin-done = You are opted in in this chat.
budget-not-configured = not configured
budget-status = Weekly budget remaining:
    You: { $user }
    Chat: { $chat }
budget-user-exhausted = Your weekly budget is exhausted. Use /budget to check your status.
budget-chat-exhausted = This chat's weekly budget is exhausted. Use /budget to check status.
character-unavailable = Character selection is unavailable.
character-none-found = No characters found.
character-search-error = Could not search Chub.ai.
character-default-active = The default character is active.
character-set-usage = Use /character set <id>.
character-selected = Character selected: { $name }
character-select-error = Could not select that character.
character-current = Character: { $name }
    Search Chub.ai for a character.
character-search-button = Search
character-return-default = Return to default
character-restore-button = Restore { $name }
character-inline-help-title = Open character search from a chat
character-inline-help-text = Use /character to search.
character-inline-header-title = Search Chub.ai
character-inline-header-text = Search Chub.ai characters. Add /nsfw to include NSFW results.
character-inline-header-desc = Add /nsfw to include NSFW results
character-inline-error-title = Search failed
character-inline-empty-title = No characters found
character-inline-empty-text = Try a different search.
character-inline-next-title = Next page
character-inline-next-text = Continue searching Chub.ai.
character-set-button = Set character
character-invalid-action = Invalid character action.
character-chat-not-found = Chat not found.
character-admin-only = Only chat administrators can change the character.
character-default-selected = Default character selected.
character-user-restored-default = { $user } restored the default character.
character-user-selected = { $user } selected { $name }.
character-change-failed = Could not change the character.
language-usage = Use /language ru, en, uk, pt, hi, or id.
language-set = Language: { $locale }
shell-admin-only = Only Slusha admins can change shell settings.
shell-usage = Use /shell on or /shell off.
shell-set = Shell { $mode }.
hatemode-on = Hatemode on.
hatemode-off = Hatemode off.
lobotomy-confirm = Send /lobotomy confirm to reset the session and delete the chat workspace.
lobotomy-reset-failed = Could not delete the chat workspace; the session was not reset.
session-reset = Session reset.
image-model-unsupported = The selected model cannot process images. Choose an image-capable model in settings.
image-history-unsupported = This conversation contains images the selected model cannot process. Choose an image-capable model or use /forget.
image-session-unsupported = This session contains images the selected model cannot process. Choose an image-capable model or use /forget.
image-unavailable = This image is no longer available or exceeds the 20 MB limit.
reply-failed = Could not generate a reply. Please try again.
reply-training-denied = OpenCode Go blocked this model because it trains on request data. Choose a model not marked as training in settings.
trace-usage = Reply to one of my messages with /trace.
trace-missing = No trace was recorded for that reply.
trace-unavailable = The Langfuse link is unavailable right now.
trace-pending = Waiting for Langfuse to receive the trace…
trace-timeout = The trace hasn’t appeared in Langfuse yet. Try /trace again later.
help = Commands:
    /start — greet and open settings (in private chat)
    /help — show this help
    /character — view, search, or change character
    /budget — check remaining weekly budget
    /optout — stop sending your new messages to AI in this chat
    /optin — allow your new messages again

    Admin commands:
    /language <ru|en|uk|pt|hi|id> — set chat language
    /hatemode — toggle hatemode
    /shell <on|off> — toggle shell tool (Slusha admins only)
    /forget — start a fresh conversation context
    /lobotomy confirm — reset context and wipe workspace files
