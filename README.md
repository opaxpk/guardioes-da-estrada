# Guardiões da Estrada · intercomunicador do motoclube

App web (PWA) para os membros dos **Guardiões da Estrada** falarem entre motas
durante os passeios, com os auriculares Bluetooth do capacete. Funciona igual em
Android e iPhone: instala-se a partir do link, sem lojas de apps.

Tudo corre nos planos gratuitos da Cloudflare: o site e o servidor num Worker,
os canais em Durable Objects e a voz no Realtime SFU (1.000 GB grátis por mês).

## O que a fase 1 faz

- **Canal do clube** sempre disponível: os membros entram com um toque, sem código.
- **Convite de membro** por link (`/#convite=CHAVE_DO_CLUBE`). Sem contas nem palavras-passe.
- **Passeio com convidados**: código de 4 letras e QR que vale 24 horas.
- **Voz automática** (o microfone abre quando se fala), **sempre aberto** ou **carregar para falar**.
- **Batedor e vassoura**: qualquer membro marca as funções; o batedor tem o botão "Atenção" que toca um sinal a todos.
- **Avisos falados**: "Rui entrou", "Ana perdeu a rede", "Ana voltou".
- **Ecrã sempre ligado** enquanto se está no canal (Screen Wake Lock).
- **Volta a entrar sozinho** quando a rede falha (túneis, serra).
- **Atualizações**: a app compara a sua versão com a do servidor ao abrir, de 30 em 30 minutos e quando volta ao ecrã.
  Se houver versão nova aparece "Atualizar"; nas definições há "Procurar atualizações". Nunca atualiza a meio de um canal,
  e o servidor recusa entradas de versões antigas com o aviso "Atualiza antes de entrar".
- Máximo de 10 pessoas por canal.

## Publicar na Cloudflare (uma vez)

1. Cria uma conta gratuita em [dash.cloudflare.com](https://dash.cloudflare.com).
2. **Servidor de voz:** no painel, vai a *Realtime* → *Serverless SFU* → *Create application*. Guarda o **App ID** e o **App token**.
3. **Site:** *Workers & Pages* → *Create* → *Import a repository* → escolhe `guardioes-da-estrada`.
   - Build command: `npm run build`
   - Deploy command: `npx wrangler deploy`
4. Depois da primeira publicação, no Worker vai a *Settings* → *Variables and Secrets* e cria três **secrets**:
   - `SFU_APP_ID`: o App ID do passo 2
   - `SFU_APP_TOKEN`: o App token do passo 2
   - `CLUB_KEY`: uma frase longa e difícil de adivinhar (é a chave do clube)
5. Volta a publicar (*Deployments* → *Retry deployment*, ou faz um commit).

O endereço fica parecido com `https://guardioes-da-estrada.<o-teu-subdominio>.workers.dev`.

### Convidar membros

Envia a cada membro o link `https://<endereço>/#convite=<CLUB_KEY>`. Quem o abre fica membro naquele telemóvel.
Para tirar o acesso a toda a gente, muda o `CLUB_KEY` e envia um link novo aos membros.

### Instalar no telemóvel

- **iPhone:** abre o link no Safari → botão Partilhar → *Adicionar ao ecrã principal*.
- **Android:** abre no Chrome → menu ⋮ → *Instalar app*.

## Desenvolvimento

```bash
npm install
npm run check          # tipos + build
node tests/e2e-server.mjs   # testa o servidor com um servidor de voz falso (precisa de npm run build antes)
```

Para testar com voz real localmente, copia `.dev.vars.example` para `.dev.vars`, preenche-o e corre
`npm run build && npx wrangler dev`.

### Estrutura

| Pasta | O quê |
| --- | --- |
| `src/client` | A app (TypeScript sem framework): ecrãs, microfone, WebRTC, ecrã ligado, atualizações |
| `src/server` | Worker (API e ficheiros) e Durable Object `Room` (um por canal) |
| `src/shared` | Tipos e regras partilhados |
| `tests` | Teste de ponta a ponta do servidor e servidor de voz falso |

Cada membro tem duas ligações WebRTC ao servidor de voz: uma envia a sua voz, a outra recebe a dos outros.
O Durable Object guarda quem está no canal e avisa todos por WebSocket; o token do servidor de voz nunca sai do servidor.

### Limites conhecidos

- O telemóvel tem de ficar com o ecrã ligado e a app à frente. No iPhone, uma app web perde o microfone quando o ecrã bloqueia.
- O botão do auricular para "carregar para falar" depende do telemóvel; o botão grande no ecrã funciona sempre.
