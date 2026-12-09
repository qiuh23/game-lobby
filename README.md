# Game Lobby

A standalone static lobby for Magical Athlete, Wizard Friends, Catan Friends, and Seven Wonders Duel Friends. Each build contains only the game origins for its own edition, and room invitations stay on the server identified by their prefix.

| Edition | Hosting | Build output |
| --- | --- | --- |
| CN | Nginx on Aliyun ECS at `magical-athlete-online.cn` | `dist/cn` |
| Global | Cloudflare Workers Static Assets at `game-lobby.qiuh23.workers.dev` | `dist/global` |

Use Node.js 24 or later and Python 3.12 or later for the archive tests. Wrangler is the only development dependency.

```sh
npm ci
npm test
npm run build
npm run worker:check
npm run preview:cn
npm run preview:global
```

The preview commands listen on loopback at ports 4173 and 4174 by default. Pass a port with `npm run preview:cn -- 5000` or set `PORT`. A build from a new local repository records a zero revision until the first commit.

See the [deployment guide](docs/deployment.md) for host setup, authorization, releases, and rollback.
