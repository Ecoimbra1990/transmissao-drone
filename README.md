# Vigia — transmissão de drone

MVP de um painel web para o comandante acompanhar vídeo RTMP de um DJI Mavic 3T, gravações e posição recebida por telemetria.

## O que já está incluído

- Acesso administrativo por usuário/senha, com sessão protegida por cookie `HttpOnly` e limite de tentativas.
- QR code com link de acesso por transmissão, criado pelo administrador e compartilhado com convidados; convidados só acessam o vídeo ao vivo.
- O administrador pode substituir ou revogar o link; isso invalida links anteriores e encerra sessões de convidados.
- Ingestão RTMP e reprodução web via HLS, com autenticação do publisher e do leitor.
- Gravação automática em segmentos MP4; arquivos mantidos por sete dias e listados no painel para download.
- Mapa local em grade que mostra a última posição recebida por uma integração de telemetria, sem enviar coordenadas a provedores de mapa externos.

O vídeo RTMP e a posição do drone são dados independentes. O painel **não** se conecta diretamente ao DJI Cloud Service nem presume que o RTMP contenha GPS. O endpoint de telemetria abaixo é a interface para um adaptador autorizado da DJI Cloud API; o formato exato de eventos/credenciais precisa ser configurado conforme a conta, o aplicativo e os recursos habilitados para o Mavic 3T.

### Acesso do administrador e dos convidados

O administrador entra com `DASHBOARD_USER` e `DASHBOARD_PASSWORD`. No painel, clique em **Gerar QR code** e compartilhe a imagem ou o link. Ao abrir o link, o navegador do convidado é autenticado diretamente para assistir ao vídeo; ele não recebe acesso ao mapa, às gravações nem aos controles administrativos.

O link é um segredo bearer e permanece ativo até ser revogado ou substituído. No modo local Node.js, ele fica em memória e deixa de valer após reiniciar o servidor; com Supabase, o registro persiste no banco. A sessão de cada navegador expira após oito horas de inatividade. O token de acesso é enviado no fragmento do link (após `#`) para que não seja incluído na requisição inicial ao servidor. O QR usa o endereço aberto pelo administrador; para compartilhar por outro domínio, defina `PUBLIC_BASE_URL`. O endereço precisa ser alcançável pelos convidados e, fora de uma rede local confiável, deve usar HTTPS.

## Supabase e Cloudflare Pages

O frontend pode usar Supabase Auth e a Edge Function `vigia-api` para login administrativo, links QR e telemetria. O MediaMTX, a entrada RTMP, a reprodução HLS e os arquivos de gravação continuam exigindo um servidor de mídia separado; o Pages e as Edge Functions não substituem esse serviço.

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

4. Configure `DJI_TELEMETRY_TOKEN` como secret da Edge Function no painel Supabase. Não use a chave publishable como proteção para a telemetria.
5. Publique novamente o frontend no Pages. O login do painel nessa modalidade usa e-mail e senha do Supabase Auth.

O QR e a telemetria passam a ser persistidos no Supabase. O painel ainda precisa de um gateway MediaMTX acessível para que convidados assistam ao vídeo e administradores vejam gravações. A integração desse gateway não é fornecida pelo Supabase.

## Iniciar no Windows sem Docker

Requisitos: Node.js 22+ e PowerShell. Na primeira execução, o inicializador baixa o MediaMTX standalone do release oficial, verifica o SHA-256, compila o painel, inicia os dois serviços e abre o navegador.

1. Copie `.env.example` para `.env` e substitua os valores de exemplo por segredos aleatórios. A senha do painel precisa ter pelo menos 12 caracteres.
2. No PowerShell, na pasta do projeto, execute:

   ```powershell
   Copy-Item .env.example .env
   notepad .env
   powershell -ExecutionPolicy Bypass -File .\start-local.ps1
   ```

3. Pressione `Ctrl+C` no PowerShell para encerrar o painel e o MediaMTX.

O MediaMTX é obtido do [release oficial](https://github.com/bluenviron/mediamtx/releases/tag/v1.22.1) e fica em `tools/`, ignorado pelo Git. Este modo é para desenvolvimento/teste local; para o controle DJI publicar de outra rede, o computador ainda precisa estar alcançável na rede e a porta RTMP roteada com segurança.

## Iniciar com Docker

Requisitos: Docker Desktop com Compose e Node.js 22+ (somente se quiser compilar/rodar o painel fora do Docker).

1. Copie `.env.example` para `.env` e substitua todos os valores de exemplo por segredos aleatórios. A senha do painel precisa ter pelo menos 12 caracteres.
2. Crie a pasta `recordings`.
3. Execute `docker compose up --build`.
4. Abra `http://localhost:3000` e entre com `DASHBOARD_USER` e `DASHBOARD_PASSWORD`.

Para compilar e executar o painel fora do Docker, rode `npm install`, `npm run build` e `npm start`; MediaMTX ainda precisa estar acessível em `127.0.0.1:8888`. Configure as mesmas variáveis do `.env` no ambiente do processo Node.

## Configuração RTMP no DJI Cloud Service

No aplicativo/serviço DJI compatível com transmissão RTMP, informe o destino de publicação:

```text
rtmp://<IP-ou-domínio-alcançável>:1935/mavic3t?token=<valor-de-DJI_RTMP_TOKEN>
```

O DJI Cloud Service precisa permitir uma URL RTMP personalizada com query string para esse método de autenticação. Se a sua versão não aceitar esse formato, será necessário adaptar a autenticação ao método de publicação suportado antes de conectar o drone. Não coloque essa URL em páginas públicas nem compartilhe o token.

Em operação remota, o host precisa ser alcançável pelo serviço DJI e a porta RTMP precisa estar roteada. RTMP sem TLS expõe credenciais/conteúdo no caminho de rede: use uma rede privada/VPN ou uma terminação segura adequada; não exponha a porta diretamente à internet sem avaliar os controles de rede. O exemplo publica apenas `1935`; HLS e API do MediaMTX ficam internos ao Compose.

## Integração de telemetria

Um serviço de integração autorizado pode enviar a última posição ao painel:

```http
POST /api/telemetry
X-Telemetry-Token: <valor-de-DJI_TELEMETRY_TOKEN>
Content-Type: application/json

{
  "latitude": -23.55052,
  "longitude": -46.63331,
  "altitude": 120,
  "heading": 85,
  "timestamp": "2026-12-19T15:00:00.000Z"
}
```

`latitude` e `longitude` são obrigatórios. `altitude`, `heading` e `timestamp` são opcionais. A posição é considerada desatualizada após 60 segundos e fica apenas em memória neste MVP. O mapa usa uma grade local para não compartilhar a localização com serviços cartográficos de terceiros; uma camada cartográfica real exige tiles hospedados pela própria unidade ou por um provedor aprovado. Restrinja esse endpoint à integração autorizada e mantenha o token fora do navegador.

## Gravações e configuração

MediaMTX grava em `./recordings/mavic3t/` em segmentos de cinco minutos e apaga gravações com mais de sete dias. Ajuste `recordSegmentDuration` e `recordDeleteAfter` em `mediamtx.yml` conforme a política de retenção e o espaço disponível. Proteja a pasta de gravações e faça backups conforme as regras da unidade.

Antes de produção, configure HTTPS para o painel, rotação de segredos, política de retenção aprovada e a integração oficial/compatível de telemetria. O login deste MVP usa uma conta de operador configurada por ambiente; ainda não há gestão de usuários, recuperação de senha ou integração com diretório corporativo.
