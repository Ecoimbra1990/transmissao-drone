# COPPM RPAS — transmissão de drones

Painel para acompanhar múltiplos fluxos RTMP de drones via HLS, com multitela e gravações.

## Identidade visual — Polícia Militar da Bahia

O painel adota a identidade COPPM RPAS com base no sistema visual fornecido:

- **Canvas** `#dcd3bd`, **superfícies escuras** `#00000099` / `#111111`, **texto** `#111111` / `#ffffff` e **destaque informativo** `#8ab4f8`.
- **Tipografia**: Montserrat (títulos e ações), Oswald (rótulos e cabeçalhos de seção em caixa alta) e Open Sans (corpo).
- **Forma**: cantos retos (`2px`), contraste plano, sombras leves apenas em painéis e barras de status.
- **Responsivo**: sidebar recolhe no topo em telas estreitas, grade multitela vira coluna única, alvos de toque mínimos de `44px`.

## Compatibilidade iOS / Safari

- Reprodução via **HLS nativo** (`application/vnd.apple.mpegurl`) priorizada em iPhone, iPad e macOS, sem depender de Media Source Extensions.
- Atributos `playsinline`, `webkit-playsinline` e `x-webkit-airplay="allow"` para evitar reprodução forçada em tela cheia e permitir AirPlay.
- `viewport-fit=cover` e `100dvh` para respeitar a área segura do dispositivo.
- **Tela cheia**: usa `webkitRequestFullscreen` quando disponível e fallback em modo tela cheia por CSS quando a API de Fullscreen de elemento não existe no Safari iOS; o vídeo individual continua com o controle nativo do Safari.
- Limitações conhecidas: a seleção manual de qualidade e a leitura de estimativa de banda dependem do HLS nativo e podem não estar disponíveis no Safari iOS.

## O que já está incluído

- Acesso administrativo local por usuário/senha, com sessão protegida por cookie `HttpOnly` e limite de tentativas; o site hospedado usa Supabase Auth.
- Multitela com caminhos RTMP independentes e sessão/QR por drone, armazenados no Supabase no painel hospedado.
- Compartilhamento do link pelo WhatsApp com mensagem preenchida; o operador confirma o envio.
- O administrador pode substituir ou revogar o link; isso invalida links anteriores e encerra sessões de convidados.
- Ingestão RTMP e reprodução web via HLS, com autenticação do publisher e do leitor.
- Gravação automática em segmentos MP4; arquivos mantidos por sete dias e listados no painel para download.
- **Espectadores assistindo**: contagem de sessões ativas de convidados em tempo real, total e por drone, exibida na faixa de status e em cada cartão de transmissão (`/api/viewer-stats`).
- **Gestão de usuários**: criar e excluir administradores e alterar a própria senha na aba "Usuários" (`/api/admin-users`, `/api/change-password`). No modo local, tudo persiste no banco SQLite `vigia.db` (ou `VIGIA_DB_FILE`): `vigia_admins` (semeado de `DASHBOARD_USER`/`DASHBOARD_PASSWORD`, senhas scrypt), `vigia_streams` (drones/streams configurados, `/api/streams`), `vigia_viewer_links` (QR por drone), `vigia_sessions` (sessões de admin e convidado) e `vigia_viewer_sessions` (espectadores ativos por drone). Sessões expiradas são removidas no boot, e trocar senha, excluir usuário ou revogar/regenerar QR revoga as sessões correspondentes.

Cada drone usa um caminho RTMP seguro (por exemplo, `mavic3t` ou `drone-2`). O painel não se conecta diretamente ao DJI Cloud Service; o serviço DJI precisa publicar para o destino RTMP apresentado pelo painel.

### Acesso do administrador e dos convidados

No painel local, o administrador entra com `DASHBOARD_USER` e `DASHBOARD_PASSWORD`. O seletor de QR relaciona os drones configurados no SQLite (`/api/streams`) aos `stream names` ativos no MediaMTX (`/api/live-streams`); selecione um drone/stream, gere seu QR e compartilhe o link. O QR abre diretamente a rota `/watch?drone=<dronePath>#watch=<token>`, sem pedir login do portal, e o convidado só pode assistir ao fluxo correspondente ao token.

No modo local, usuários, drones/streams, links e sessões persistem no `vigia.db` após reiniciar o painel. Para convidados externos, configure `PUBLIC_BASE_URL` com o endereço HTTPS público do notebook (ou do túnel Cloudflare); sem isso o QR usa `localhost` e só funciona no próprio computador.

Para publicar o painel local pela internet, mantenha o Caddy em execução com `caddy run --config .\Caddyfile` e encaminhe TCP 80 e 443 do roteador ao notebook. O Caddy faz HTTPS e encaminha o painel para `127.0.0.1:3000`; não encaminhe as portas 3000, 8888 ou 9997. Encaminhe TCP 1935 apenas para a entrada RTMP do MediaMTX. Compartilhe com operadores externos somente os QR codes de visualização; não compartilhe as credenciais de administrador. O No-IP precisa continuar atualizado, e o painel/MediaMTX/Caddy precisam permanecer ligados no notebook.

## Integração opcional com Supabase e Cloudflare Workers

O frontend hospedado usa Supabase Auth e a Edge Function `vigia-api` para login, cadastro de drones, QR e emissão de tickets temporários de vídeo. O MediaMTX continua no notebook; o Worker não inicia processos locais. O gateway HTTPS do notebook expõe somente `/live/*`, sem publicar o painel administrativo ou a API de controle.

1. Configure `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` e `VITE_MEDIA_GATEWAY_URL=https://dronecoppm.servecounterstrike.com` no `.env` antes de compilar. Essas variáveis `VITE_*` são públicas; nunca coloque segredos nelas.
2. No Supabase, configure os secrets `STREAM_TICKET_SECRET`, `MEDIA_GATEWAY_URL`, `RTMP_PUBLIC_HOST` e `DJI_RTMP_TOKEN`. `STREAM_TICKET_SECRET` deve ter pelo menos 32 caracteres e ser exatamente igual no Supabase e no `.env` do notebook. `MEDIA_GATEWAY_URL` deve ser `https://dronecoppm.servecounterstrike.com`; `RTMP_PUBLIC_HOST` é o hostname No-IP.
3. No terminal do projeto, vincule o CLI ao projeto criado e aplique as migrações:

   ```powershell
   npx supabase link --project-ref <project-ref>
   npx supabase db push
   npx supabase functions deploy vigia-api --no-verify-jwt
   ```

4. Crie o usuário administrador em Supabase Auth e desative novos cadastros públicos. No SQL Editor, autorize esse usuário na lista administrativa:

   ```sql
   insert into public.vigia_admins (user_id)
   select id from auth.users where email = 'SEU_EMAIL'
   on conflict (user_id) do nothing;
   ```

5. Publique o diretório `dist` no Worker `transmissao-drone` com `npx wrangler deploy --keep-vars`. O login hospedado usa e-mail e senha do Supabase Auth.

O histórico já gravado na tabela `vigia_telemetry` é preservado, mas o aplicativo deixa de coletar/exibir telemetria. O Pages obtém tickets de curta duração do Supabase; o gateway local valida a assinatura antes de servir cada playlist e segmento HLS.

## Iniciar no Windows sem Docker

Requisitos: Node.js 22+, PowerShell e FFmpeg instalado no Windows e disponível no `PATH`. Na primeira execução, o inicializador baixa o MediaMTX standalone do release oficial, verifica o SHA-256, compila o painel em modo local, inicia o painel local e abre o navegador. O modo local também é aplicado a convidados que entrem por um domínio configurado como `PUBLIC_BASE_URL`. O MediaMTX inicia pelo botão do painel depois de verificar as portas locais 1935, 8888 e 9997.

1. Copie `.env.example` para `.env` e troque todos os valores `troque-...` por credenciais novas. Use o mesmo valor forte de `STREAM_TICKET_SECRET` que configurou no Supabase. A senha do painel precisa ter pelo menos 12 caracteres. `RTMP_PUBLIC_HOST` já está preenchido com o No-IP; configure `VITE_WHATSAPP_PHONE` com o número internacional, só dígitos, se quiser abrir uma conversa predeterminada.
2. No PowerShell, na pasta do projeto, execute:

   ```powershell
   Copy-Item .env.example .env
   notepad .env
   powershell -ExecutionPolicy Bypass -File .\start-local.ps1
   ```

3. Use **Testar portas e iniciar** no painel. O teste verifica somente portas locais; não confirma encaminhamento do roteador, CGNAT nem acesso externo. Pressione `Ctrl+C` no PowerShell para encerrar o painel e o MediaMTX.

O painel local fica vinculado a `127.0.0.1:3000`; HLS e API do MediaMTX ficam em loopback. A entrada RTMP escuta em TCP 1935. Mantenha o atualizador No-IP funcionando e encaminhe TCP 1935 ao notebook. Para acesso externo ao painel, configure `PUBLIC_BASE_URL=https://dronecoppm.win`, mantenha o Caddy em execução e encaminhe TCP 80 e 443 ao notebook. O domínio público configurado em HTTPS redireciona acessos HTTP para HTTPS; configure também o redirecionamento no proxy de borda para que credenciais enviadas por uma página HTTP nunca cheguem sem criptografia. A página local continua protegida por login; convidados devem receber QR codes de visualização. Libere as portas necessárias no Firewall do Windows. No modo Docker, o MediaMTX continua sendo gerenciado pelo Compose, não pelo botão local.

## Iniciar com Docker

Requisitos: Docker Desktop com Compose e Node.js 22+ (somente se quiser compilar/rodar o painel fora do Docker). A imagem do painel instala FFmpeg para gerar as variantes HLS.

1. Copie `.env.example` para `.env` e substitua todos os valores de exemplo por segredos aleatórios. A senha do painel precisa ter pelo menos 12 caracteres.
2. Crie a pasta `recordings`.
3. Execute `docker compose up --build`.
4. Abra `http://localhost:3000` e entre com `DASHBOARD_USER` e `DASHBOARD_PASSWORD`.

Para compilar e executar o painel fora do Docker, rode `npm install`, `npm run build` e `npm start`; instale FFmpeg e configure `HLS_TRANSCODE=true` e `FFMPEG_EXECUTABLE` para habilitar as variantes. O controle de processo do botão é habilitado pelo inicializador Windows; no Docker, use `docker compose up --build`.

## Configuração RTMP no DJI Cloud Service

No aplicativo/serviço DJI compatível com transmissão RTMP, informe o destino de publicação:

```text
rtmp://<IP-ou-domínio-alcançável>:1935/<caminho-do-drone>?token=<DJI_RTMP_TOKEN>
```

Cada cartão fornece o caminho e permite copiar o destino completo após login no painel local. O token RTMP atual é compartilhado entre os caminhos configurados; proteja-o e rotacione-o se for exposto. O DJI Cloud Service precisa aceitar uma URL RTMP personalizada com query string.

Em operação remota, o host precisa ser alcançável pelo serviço DJI e a porta RTMP precisa estar roteada. RTMP sem TLS expõe credenciais/conteúdo no caminho de rede: avalie os controles com a TI antes de expor a porta à internet. O botão só testa disponibilidade local; não testa a rota pública.

## Multitela e compartilhamento

Use **Adicionar drone** para criar um cartão e um caminho RTMP independente. A lista é armazenada no navegador local. A quantidade simultânea depende da CPU, memória e largura de banda do computador e da rede.

No modo local, a multitela detecta automaticamente os `stream names` ativos no MediaMTX e cria os players somente quando o operador publica RTMP; sem transmissão, a área fica vazia. A quantidade de fluxos detectados limita as telas simultâneas e a visualização com todas na tela cheia. **Telas simultâneas** limita quantos dos fluxos ativos são reproduzidos de cada vez; a quantidade escolhida fica salva no navegador. A opção **Todas na tela cheia** faz o botão **Tela cheia** mostrar todas as transmissões ativas de uma vez, ignorando temporariamente esse limite; sem ela, a tela cheia mantém a quantidade escolhida. A preferência também fica salva no navegador. A grade se adapta a celulares, tablets, notebooks e desktops. No modo local e no Docker, FFmpeg gera variantes HLS de até 1080p, 720p e 480p para cada transmissão ativa, sem ampliar a imagem acima da resolução de origem. O seletor de qualidade permite escolher uma variante ou deixar o player no modo automático. A transcodificação aumenta o uso de CPU e pode adicionar latência; `HLS_TRANSCODE_MAX_STREAMS` limita quantos drones são transcodificados ao mesmo tempo (padrão: `2`; use `0` para remover o limite, considerando a capacidade do servidor). Os demais fluxos continuam disponíveis na qualidade original. O MediaMTX publica HLS de baixa latência (`hlsVariant: lowLatency`, segmentos de `1s` e parts de `200ms`), e o proxy `/live/*` repassa os parâmetros `_hls_msn`, `_hls_part` e `_hls_skip` com `Cache-Control: no-store`. O player usa `hls.js` em `lowLatencyMode` com `liveSyncDurationCount: 1`, `maxLiveSyncPlaybackRate: 1.5` e buffer limitado a `6s`, com reconexão automática para manter a transmissão o mais próxima do ao vivo (tipicamente 1–2s no modo local). Quando `HLS_TRANSCODE=true`, o FFmpeg usa segmentos de `1s`, keyframe a cada `1s`, `nobuffer` e `probesize` mínimo para reduzir o atraso de inicialização e transcodificação. O indicador de rede usa a estimativa de download do player ou, quando disponível, a informação de conexão fornecida pelo navegador. Alguns navegadores não expõem essas métricas, então o painel informa quando não há medição disponível.

O player usa HLS nativo nos navegadores que o oferecem e hls.js com Media Source Extensions nos demais. Isso cobre navegadores atuais com suporte a uma dessas tecnologias; não é possível garantir compatibilidade com navegadores antigos, desatualizados ou que bloqueiem reprodução de mídia. A escolha manual de qualidade também pode não estar disponível no HLS nativo, por limitações da API do navegador.

O botão WhatsApp abre uma conversa com o link preenchido; o operador sempre confirma o envio. Com `VITE_WHATSAPP_PHONE` vazio, dispositivos compatíveis podem abrir o compartilhamento nativo com a imagem QR; no desktop, abre o WhatsApp para escolher o destinatário. Envio automático para um número exige integração oficial WhatsApp Business API, credenciais e configuração aprovadas.

## Gravações e configuração

As gravações são opcionais e começam desligadas. No painel local, o administrador pode ativar ou desativar a gravação individualmente em cada drone; ao desligar, a gravação em andamento é encerrada sem interromper o vídeo. Arquivos já criados são preservados. MediaMTX salva em `./recordings/<caminho-do-drone>/`, em segmentos de cinco minutos, e apaga gravações com mais de sete dias. Ajuste `recordSegmentDuration` e `recordDeleteAfter` em `mediamtx.yml` conforme a política de retenção e o espaço disponível. Proteja a pasta de gravações e faça backups conforme as regras da unidade.

Antes de produção, configure um gateway HTTPS aprovado para os convidados, faça rotação de segredos e defina uma política de retenção. O painel local usa credenciais configuradas no `.env`; a hospedagem Pages usa Supabase Auth.
