admin-only = Apenas administradores do chat podem fazer isso.
settings-button = Configurações
optout-done = Você desativou o envio das suas novas mensagens para a IA neste chat.
optin-done = Você reativou o envio das suas mensagens neste chat.
budget-not-configured = não configurado
budget-status = Orçamento semanal restante:
    Você: { $user }
    Chat: { $chat }
budget-user-exhausted = Seu orçamento semanal acabou. Use /budget para verificar.
budget-chat-exhausted = O orçamento semanal deste chat acabou. Use /budget para verificar.
character-unavailable = Seleção de personagem indisponível.
character-none-found = Nenhum personagem encontrado.
character-search-error = Não foi possível pesquisar no Chub.ai.
character-default-active = O personagem padrão está ativo.
character-set-usage = Use /character set <id>.
character-selected = Personagem selecionado: { $name }
character-select-error = Não foi possível selecionar este personagem.
character-current = Personagem: { $name }
    Pesquise um personagem no Chub.ai.
character-search-button = Pesquisar
character-return-default = Voltar ao padrão
character-restore-button = Restaurar { $name }
character-inline-help-title = Abra a busca de personagens a partir de um chat
character-inline-help-text = Use /character para pesquisar.
character-inline-header-title = Pesquisar no Chub.ai
character-inline-header-text = Pesquise personagens no Chub.ai. Adicione /nsfw para incluir NSFW.
character-inline-header-desc = Adicione /nsfw para resultados NSFW
character-inline-error-title = Falha na busca
character-inline-empty-title = Nenhum personagem encontrado
character-inline-empty-text = Tente outra pesquisa.
character-inline-next-title = Próxima página
character-inline-next-text = Continuar pesquisando no Chub.ai.
character-set-button = Definir personagem
character-invalid-action = Ação inválida.
character-chat-not-found = Chat não encontrado.
character-admin-only = Apenas administradores podem trocar o personagem.
character-default-selected = Personagem padrão selecionado.
character-user-restored-default = { $user } restaurou o personagem padrão.
character-user-selected = { $user } selecionou { $name }.
character-change-failed = Não foi possível alterar o personagem.
language-usage = Use /language ru, en, uk, pt, hi ou id.
language-set = Idioma: { $locale }
shell-admin-only = Só os administradores do Slusha podem alterar as configurações do shell.
shell-usage = Use /shell on ou /shell off.
shell-set = Shell: { $mode }.
hatemode-on = Hatemode ativado.
hatemode-off = Hatemode desativado.
lobotomy-confirm = Envie /lobotomy confirm para reiniciar a sessão e apagar os arquivos do chat.
lobotomy-reset-failed = Não foi possível apagar os arquivos do chat; a sessão não foi reiniciada.
session-reset = Sessão reiniciada.
reply-failed = Não foi possível gerar uma resposta. Tente novamente.
reply-training-denied = O OpenCode Go bloqueou este modelo porque ele treina com dados das solicitações. Escolha nas configurações um modelo sem a indicação de treinamento.
trace-usage = Responda a uma das minhas mensagens com /trace.
trace-missing = Nenhum trace foi registrado para essa resposta.
trace-unavailable = O link do Langfuse não está disponível no momento.
trace-pending = Aguardando o trace aparecer no Langfuse…
trace-timeout = O trace ainda não apareceu no Langfuse. Tente /trace novamente mais tarde.
help = Comandos:
    /start — saudação e configurações (em chat privado)
    /help — mostrar esta ajuda
    /character — ver, pesquisar ou trocar personagem
    /budget — ver orçamento semanal restante
    /optout — parar de enviar suas novas mensagens à IA neste chat
    /optin — permitir suas novas mensagens novamente

    Comandos de admin:
    /language <ru|en|uk|pt|hi|id> — idioma do chat
    /hatemode — alternar hatemode
    /shell <on|off> — ativar ou desativar shell (apenas administradores do Slusha)
    /forget — iniciar novo contexto de conversa
    /lobotomy confirm — reiniciar contexto e apagar arquivos do chat
business-connected = O Slusha foi conectado à sua conta do Telegram Business e responderá em seu nome nos chats selecionados.

    O que é armazenado e por quê:
    • Mensagens, edições e metadados de anexos nesses chats são armazenados no banco de dados do Slusha para manter o contexto da conversa, pesquisar o histórico e executar lembretes.
    • Cada chat tem sua própria sessão e espaço de trabalho isolado (arquivos e notas como ~/memory.md) e usa as configurações do seu chat privado (modelo, prompt, personagem, idioma).
    • As mensagens são enviadas ao provedor de IA configurado para gerar respostas.
    • Mensagens apagadas são removidas do contexto ativo e do histórico armazenado.
    • O envio de traces (Langfuse) está desativado para chats comerciais — essas conversas não são enviadas ao Langfuse.

    Você pode restringir os chats ou desconectar o bot a qualquer momento em Configurações do Telegram → Telegram Business → Chatbots.
business-connected-no-reply = O Slusha foi conectado à sua conta do Telegram Business, mas a permissão de resposta está desativada, portanto ele não responderá até que você a ative.

    O que é armazenado e por quê:
    • Mensagens, edições e metadados de anexos nos chats selecionados são armazenados no banco de dados do Slusha para manter o contexto da conversa, pesquisar o histórico e executar lembretes.
    • Cada chat tem sua própria sessão e espaço de trabalho isolado (arquivos e notas como ~/memory.md) e usa as configurações do seu chat privado (modelo, prompt, personagem, idioma).
    • As mensagens são enviadas ao provedor de IA configurado ao responder.
    • Mensagens apagadas são removidas do contexto ativo e do histórico armazenado.
    • O envio de traces (Langfuse) está desativado para chats comerciais — essas conversas não são enviadas ao Langfuse.

    Você pode alterar permissões, limitar chats ou desconectar o bot a qualquer momento em Configurações do Telegram → Telegram Business → Chatbots.
business-reply-enabled = A permissão de resposta foi ativada. O Slusha responderá em seu nome nos chats selecionados do Telegram Business.
business-reply-disabled = A permissão de resposta foi desativada. O Slusha não responderá nos seus chats do Telegram Business até que você a reative.
business-disconnected = O Slusha foi desconectado da sua conta do Telegram Business e não responderá mais em seu nome.
