# Vigia — transmissão de drones

Painel para acompanhar múltiplos fluxos RTMP de drones via HLS, com multitela e gravações.

## O que já está incluído

- Acesso administrativo local por usuário/senha, com sessão protegida por cookie `HttpOnly` e limite de tentativas; o site hospedado usa Supabase Auth.
- Multitela com caminhos RTMP independentes e uma sessão/QR por drone no painel local.
- Compartilhamento do link pelo WhatsApp com mensagem preenchida; o operador confirma o envio.
- O administrador pode substituir ou revogar o link; isso invalida links anteriores e encerra sessões de convidados.
- Ingestão RTMP e reprodução web via HLS, com autenticação do publisher e do leitor.
- Gravação automática em segmentos MP4; arquivos mantidos por sete dias e listados no painel para download.

Cada drone usa um caminho RTMP seguro (por exemplo, `mavic3t` ou `drone-2`). O painel não se conecta diretamente ao DJI Cloud Service; o serviço DJI precisa publicar para o destino RTMP apresentado pelo painel.

### Acesso do administrador e dos convidados

No painel local, o administrador entra com `DASHBOARD_USER` e `DASHBOARD_PASSWORD`. No Pages, o login é feito pelo Supabase Auth. Selecione um drone, gere seu QR e compartilhe o link; o convidado só pode assistir ao fluxo correspondente.

No modo local, links e sessões ficam em memória e são invalidados ao reiniciar o painel. O token do QR fica no fragmento da URL. Para convidados externos, `PUBLIC_BASE_URL` precisa apontar para um endereço HTTPS público que encaminhe com segurança ao painel local; sem isso o QR usa `localhost` e só funciona no próprio computador.

## Supabase e Cloudflare Pages

O frontend hospedado usa Supabase Auth e a Edge Function `vigia-api` para login administrativo e links QR. O Pages e as Edge Functions não iniciam processos no notebook nem substituem um servidor de mídia. O controle MediaMTX e a multitela operacional estão disponíveis no painel local.

1. Configure `VITE_SUPABASE_URL` e `VITE_SUPABASE_PUBLISHABLE_KEY` nas variáveis de build do Cloudflare Pages. São valores públicos; nunca coloque a chave `service_role` ou uma secret key em variáveis `VITE_*`.
2. No terminal do projeto, vincule o CLI ao projeto criado e aplique a migração:

   ```powershell
   npx supabase link --project-ref <project-ref>
   npx supabase db push
   npx supabase functions deploy vigia-api --no-verify-jwt
   ```

3. Crie o usuário administrador em Supabase Auth e desative novos cadastros públicos. No SQL Editor, autorize esse usuário na lista administrativa:

   ```sql
   insert into public.vigia_admins (user_id)
   select id from auth.users where email = 'SEU_EMAIL'
   on conflict (user_id) do nothing;
   ```

4. Publique novamente o frontend no Pages. O login hospedado usa e-mail e senha do Supabase Auth.

O histórico já gravado na tabela `vigia_telemetry` é preservado, mas o aplicativo deixa de coletar/exibir telemetria. O vídeo no site Pages ainda exige um gateway MediaMTX/HLS público e autenticado; abrir a porta RTMP não conecta automaticamente esse gateway ao Pages.

## Iniciar no Windows sem Docker

Requisitos: Node.js 22+ e PowerShell. Na primeira execução, o inicializador baixa o MediaMTX standalone do release oficial, verifica o SHA-256, compila o painel em modo local, inicia o painel local e abre o navegador. O modo local também é aplicado a convidados que entrem por um domínio configurado como `PUBLIC_BASE_URL`. O MediaMTX inicia pelo botão do painel depois de verificar as portas locais 1935, 8888 e 9997.

1. Copie `.env.example` para `.env` e troque todos os valores `troque-...` por credenciais novas. A senha do painel precisa ter pelo menos 12 caracteres. Configure `RTMP_PUBLIC_HOST` com o nome No-IP para copiar destinos RTMP; configure `VITE_WHATSAPP_PHONE` com o número internacional, só dígitos, se quiser abrir uma conversa predeterminada.
2. No PowerShell, na pasta do projeto, execute:

   ```powershell
   Copy-Item .env.example .env
   notepad .env
   powershell -ExecutionPolicy Bypass -File .\start-local.ps1
   ```

3. Use **Testar portas e iniciar** no painel. O teste verifica somente portas locais; não confirma encaminhamento do roteador, CGNAT nem acesso externo. Pressione `Ctrl+C` no PowerShell para encerrar o painel e o MediaMTX.

O painel local fica vinculado a `127.0.0.1:3000`; HLS e API do MediaMTX ficam em loopback. A entrada RTMP escuta em TCP 1935. Para publicar de fora da rede, o computador ainda precisa de IP público alcançável e encaminhamento TCP 1935 no roteador. No modo Docker, o MediaMTX continua sendo gerenciado pelo Compose, não pelo botão local.

## Iniciar com Docker

Requisitos: Docker Desktop com Compose e Node.js 22+ (somente se quiser compilar/rodar o painel fora do Docker).

1. Copie `.env.example` para `.env` e substitua todos os valores de exemplo por segredos aleatórios. A senha do painel precisa ter pelo menos 12 caracteres.
2. Crie a pasta `recordings`.
3. Execute `docker compose up --build`.
4. Abra `http://localhost:3000` e entre com `DASHBOARD_USER` e `DASHBOARD_PASSWORD`.

Para compilar e executar o painel fora do Docker, rode `npm install`, `npm run build` e `npm start`. O controle de processo do botão é habilitado pelo inicializador Windows; no Docker, use `docker compose up --build`.

## Configuração RTMP no DJI Cloud Service

No aplicativo/serviço DJI compatível com transmissão RTMP, informe o destino de publicação:

```text
rtmp://<IP-ou-domínio-alcançável>:1935/<caminho-do-drone>?token=<DJI_RTMP_TOKEN>
```

Cada cartão fornece o caminho e permite copiar o destino completo após login no painel local. O token RTMP atual é compartilhado entre os caminhos configurados; proteja-o e rotacione-o se for exposto. O DJI Cloud Service precisa aceitar uma URL RTMP personalizada com query string.

Em operação remota, o host precisa ser alcançável pelo serviço DJI e a porta RTMP precisa estar roteada. RTMP sem TLS expõe credenciais/conteúdo no caminho de rede: avalie os controles com a TI antes de expor a porta à internet. O botão só testa disponibilidade local; não testa a rota pública.

## Multitela e compartilhamento

Use **Adicionar drone** para criar um cartão e um caminho RTMP independente. A lista é armazenada no navegador local. A quantidade simultânea depende da CPU, memória e largura de banda do computador e da rede.

O botão WhatsApp abre uma conversa com o link preenchido; o operador sempre confirma o envio. Com `VITE_WHATSAPP_PHONE` vazio, dispositivos compatíveis podem abrir o compartilhamento nativo com a imagem QR; no desktop, abre o WhatsApp para escolher o destinatário. Envio automático para um número exige integração oficial WhatsApp Business API, credenciais e configuração aprovadas.

## Gravações e configuração

MediaMTX grava em `./recordings/<caminho-do-drone>/` em segmentos de cinco minutos e apaga gravações com mais de sete dias. Ajuste `recordSegmentDuration` e `recordDeleteAfter` em `mediamtx.yml` conforme a política de retenção e o espaço disponível. Proteja a pasta de gravações e faça backups conforme as regras da unidade.

Antes de produção, configure um gateway HTTPS aprovado para os convidados, faça rotação de segredos e defina uma política de retenção. O painel local usa credenciais configuradas no `.env`; a hospedagem Pages usa Supabase Auth.
