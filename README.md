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

## Produção e qualidade

- O seletor de compartilhamento pertence ao navegador; ao escolher a tela, ele pode oferecer resolução até 1080p. A resolução/bitrate real depende de CPU, navegador, rede e do receptor.
- Configure um servidor TURN preenchendo as três variáveis do `.env.example`. STUN sozinho não conecta todos os usuários, especialmente atrás de CGNAT ou redes corporativas. Para um serviço público, use credenciais TURN temporárias, não senha fixa exposta ao cliente.
- A arquitetura é **mesh**: cada transmissor envia um fluxo a cada espectador. É ótima para salas pequenas (o padrão é 12), mas não para dezenas/centenas de pessoas. Para escala maior, substitua a camada WebRTC por uma SFU como LiveKit, mediasoup ou Janus.
- Você deve usar HTTPS e definir `PORT`/variáveis de ambiente no provedor. Render, Railway, Fly.io e um VPS com Node.js atendem bem este servidor de sinalização.

## Celular

O site é responsivo. Porém, `getDisplayMedia` (compartilhamento de tela) ainda tem suporte limitado em navegadores móveis: Android costuma funcionar melhor em Chrome recente, enquanto Safari no iPhone/iPad pode não disponibilizar compartilhamento de tela em páginas web. Assistir à transmissão funciona normalmente quando WebRTC é suportado. Isso é uma limitação da plataforma/navegador, não do layout do site.

## Segurança

Este é um protótipo funcional. Antes de abrir ao público, adicione autenticação ou convites assinados, rate limiting, logs/moderação e TURN com credenciais de curta duração. Não use para retransmitir conteúdo sem os direitos necessários.
