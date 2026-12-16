# Slusha

Smartest girl in telegram.

> Try it out - [@sl_chatbot](https://t.me/sl_chatbot) yourself or check out quotes - [@slushaquotes](https://t.me/s/slushaquotes)

## Features

- <details>
    <summary>
      Human-like responses in multiple messages
    </summary>
    <img src="https://i.ibb.co/LjYwWHH/photo-2025-02-26-20-11-54.jpg" alt="Multi-line responses">
  </details>
- <details>
    <summary>
      Characters from Chub.ai
    </summary>
    <img src="https://i.ibb.co/yFKJDxYG/photo-2025-02-26-20-11-40.jpg" alt="Character selection">
  </details>
- <details>
    <summary>
      Photo input support
    </summary>
    <img src="https://i.ibb.co/SwmDZVWp/photo-2025-02-26-20-19-10.jpg" alt="Media support showcase">
  </details>
- <details>
    <summary>
      Collects stickers shared in each chat and sends them in replies
    </summary>
    <img src=".github/assets/sticker-reply.png" alt="Slusha replying to «мяу?» with a cat sticker">
  </details>
- Manages its own memory in Markdown files using a simulated shell
- Chat summary command disabled
- <details>
    <summary>
      Smart replies with ability to answer multiple people in one go
    </summary>
    <img src="https://i.ibb.co/dJtvhfDj/photo-2025-02-26-20-11-49.jpg" alt="Smart reply">
  </details>
- Per-chat settings
- Reply threads and reactions
- <details>
    <summary>
      Optional AI telemetry
    </summary>
    <img src="https://share.cum.army/u/YQEHu9.png" alt="Langfuse screenshot">
  </details>

## Requirements

- Bun
- PostgreSQL
- OpenCode API key

## Preparation

1. `cp scripts/env.bash.example scripts/env.bash`
2. set up environment variables

## Development

Builds the Mini App and starts the backend server.

```bash
scripts/run.bash
```
