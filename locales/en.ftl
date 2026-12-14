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
business-connected = Slusha is now connected to your Telegram Business account and will reply on your behalf in the chats you selected.

    What is stored and why:
    • Messages, edits, and attachment metadata in those chats are stored in Slusha's database to keep conversation context, search chat history, and run reminders.
    • Each chat has its own isolated session and sandbox workspace (files and notes such as ~/memory.md) and uses your private-chat settings (model, prompt, character, language).
    • Messages are sent to the configured AI model provider to generate replies.
    • Deleted messages are removed from active context and stored history.
    • Trace reporting (Langfuse) is disabled for business chats — these conversations are not sent to Langfuse.

    You can limit which chats Slusha can access or disconnect the bot anytime in Telegram Settings → Telegram Business → Chatbots.
business-connected-no-reply = Slusha is connected to your Telegram Business account, but reply permission is currently off, so it will not answer messages until you allow replying.

    What is stored and why:
    • Messages, edits, and attachment metadata in selected chats are stored in Slusha's database to keep conversation context, search chat history, and run reminders.
    • Each chat has its own isolated session and sandbox workspace (files and notes such as ~/memory.md) and uses your private-chat settings (model, prompt, character, language).
    • Messages are sent to the configured AI model provider when replying.
    • Deleted messages are removed from active context and stored history.
    • Trace reporting (Langfuse) is disabled for business chats — these conversations are not sent to Langfuse.

    You can change permissions, limit chats, or disconnect the bot anytime in Telegram Settings → Telegram Business → Chatbots.
business-reply-enabled = Reply permission is now enabled. Slusha will answer on your behalf in the selected Telegram Business chats.
business-reply-disabled = Reply permission is disabled. Slusha will no longer reply in your Telegram Business chats until you re-enable it.
business-disconnected = Slusha has been disconnected from your Telegram Business account and will no longer reply on your behalf.
