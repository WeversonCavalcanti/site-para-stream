# Cinema Room

Uma sala de cinema simples, sem cadastro: participantes entram com apelido e código de sala e podem transmitir a tela para os demais. O vídeo é enviado diretamente entre os navegadores com WebRTC; o servidor só serve o site e encaminha a sinalização.

## Rodar localmente

1. Instale Node.js 20.12 ou superior.
2. No diretório deste projeto, execute `npm install`.
3. Execute `npm start`.
4. Abra `http://localhost:3000` em dois navegadores/abas para testar.
5. (Opcional) Copie `.env.example` para `.env` e preencha; o servidor carrega o arquivo sozinho.

O site (HTML, CSS e JS do navegador) fica na pasta `public/`. Só ela é servida, então `server.js`, `package.json` e `.env` nunca ficam acessíveis pela internet.

## Recursos

- Vários participantes podem transmitir ao mesmo tempo; quem entra depois recebe as transmissões em andamento.
- Parar a transmissão (pelo botão do site ou pelo do navegador) avisa todos na hora.
- Botão de tela cheia em cada vídeo e "Ativar som" quando o navegador bloquear o áudio automático.
- "Copiar convite" gera um link `?sala=...` que já preenche o código da sala.
- Se a conexão com o servidor cair, o site volta sozinho para a mesma sala.
- Para enviar o som do filme, marque "Compartilhar áudio" no seletor do navegador (funciona melhor no Chrome/Edge compartilhando uma aba).

Para testar em outro dispositivo da rede, abra `http://IP-DO-SEU-PC:3000`. Em produção, hospede com HTTPS: navegadores exigem um contexto seguro para compartilhamento de tela (a exceção é `localhost`).

## Produção

- **Hospedagem:** qualquer serviço que rode Node.js com WebSocket e HTTPS (Render, Railway, Fly.io, VPS). Vercel, Netlify e GitHub Pages não servem.
- **Health check:** configure o provedor para usar `/healthz`.
- **TURN (importante):** sem ele, parte dos usuários em 4G/5G ou redes corporativas não recebe o vídeo. O jeito mais simples é o TURN da Cloudflare: crie uma chave em Realtime → TURN Server e preencha `CLOUDFLARE_TURN_KEY_ID` e `CLOUDFLARE_TURN_API_TOKEN` nas variáveis de ambiente. O servidor gera credenciais temporárias; a chave nunca chega ao navegador.
- **Já incluído:** compressão gzip, cache de longo prazo com versão nos arquivos, cabeçalhos de segurança (CSP, HSTS, Permissions-Policy), limite de conexões e de mensagens por usuário, limite de salas e encerramento gracioso em deploys (os navegadores reconectam sozinhos).
- **Escala:** a arquitetura é **mesh**: quem transmite envia uma cópia para cada espectador. Funciona bem para grupos pequenos (até ~5 espectadores em 1080p60 com boa internet). Para dezenas de pessoas na mesma sala, troque a camada WebRTC por uma SFU (LiveKit, mediasoup, Cloudflare Realtime SFU).
- **Plano grátis do Render:** o servidor dorme após ~15 min sem uso e leva cerca de 1 min para acordar.

## Celular

O site funciona no celular para assistir. Navegadores de celular (Chrome no Android, Safari no iPhone) não oferecem compartilhamento de tela para sites, então no celular aparece o botão **Câmera** (com **Virar** entre traseira e frontal). O botão de tela aparece sozinho em qualquer navegador que passe a oferecer a função.

## Segurança

Este é um protótipo funcional. Antes de abrir ao público, adicione autenticação ou convites assinados, rate limiting, logs/moderação e TURN com credenciais de curta duração. Não use para retransmitir conteúdo sem os direitos necessários.
