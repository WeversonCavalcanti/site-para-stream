# Cinema Room

Uma sala de cinema simples, sem cadastro: participantes entram com apelido e código de sala e podem transmitir a tela para os demais. O vídeo é enviado diretamente entre os navegadores com WebRTC; o servidor só serve o site e encaminha a sinalização.

## Rodar localmente

1. Instale Node.js 20 ou superior.
2. No diretório deste projeto, execute `npm install`.
3. Execute `npm start`.
4. Abra `http://localhost:3000` em dois navegadores/abas para testar.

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
