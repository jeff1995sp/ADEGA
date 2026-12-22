# Hora Extra Drinks • Adega Jefferson

Versão para celular de 22/12/2026. Base do projeto jeff1995sp/ADEGA na versão operacao-solo, revisão 4a26c10. O destino principal é o Cloudflare Workers com o banco D1 existente. A pasta ADEGA é a raiz do projeto.

## Compartilhar pelo celular

1. Abra o endereço HTTPS da loja. Para compartilhar uma categoria específica, toque nela primeiro. Para compartilhar o cardápio completo, toque em Todos.
2. Toque no ícone de compartilhar ao lado do título da lista. Em telas maiores, ele aparece com a palavra **Enviar**.
3. Escolha **Copiar link** ou **Enviar pelo WhatsApp**. O link público abre o cardápio sem incluir os dados do pedido.
4. No painel, abra **Configurações → Links da loja** para copiar os atalhos. Compartilhe com clientes apenas o cardápio e suas categorias.

| Destino | Caminho depois do domínio |
|---|---|
| Cardápio | / |
| Águas e Refrigerantes | /#categoria/aguas-e-refrigerantes |
| Painel | /admin |
| Pedidos | /admin#orders |
| Produtos e estoque | /admin#inventory |
| Caixa | /admin#cash |
| Configurações | /admin#settings |
| TV | /tv |

O painel e a TV exigem autenticação. Os links usam o domínio em que a página foi aberta. Copie os links de uso real depois da publicação. Links gerados em localhost funcionam apenas no dispositivo de teste.

## Cadastrar produtos com foto

Em Produtos e estoque, toque em **Novo produto**. Escolha uma foto da galeria ou use a câmera. Confira a prévia, preencha nome, categoria, preço e quantidade. Marque **Ativar produto** para disponibilizá-lo e toque em **Salvar produto**. A opção de maioridade vem marcada por padrão.

O editor aceita JPG, PNG e WebP de até 8 MB. Se o envio falhar após criar o item, o cadastro fica pausado. Tente salvar de novo no mesmo formulário. Use **Editar / foto** para alterar um item e **Fotos em lote** para associar imagens a produtos existentes.

O site e a TV identificam Jefferson Felix como criador. O QR Code da tela de espera aponta para o perfil @jeff1995sp. O botão do WhatsApp inclui o perfil no texto. Copiar link mantém apenas o endereço do cardápio.

## Atualizar a loja existente

1. Extraia o ZIP. Abra a pasta ADEGA que contém wrangler.jsonc e package.json. Use Node.js 22 atualizado ou 24. Execute `npm run build` para conferir o projeto.
2. Confira a conta Cloudflare, o Worker adega-digital e o vínculo DB com o D1 da loja. Faça uma cópia de segurança do banco antes da atualização. Preserve os segredos ADEGA_ADMIN_PIN e TV_PASSCODE no ambiente do Worker. Nenhuma senha de produção acompanha o pacote.
3. Para publicar manualmente, use `npm run deploy:cloudflare` nessa pasta com o Wrangler autenticado na conta correta. Se a publicação já for automática pelo GitHub, use o fluxo existente com os arquivos da pasta ADEGA na raiz. Publicar somente a pasta public deixa a loja sem a API de pedidos.
4. Preserve os dados atuais. Não execute a instalação inicial, importação de produtos ou scripts de limpeza no banco da loja. O Worker cria a tabela do modo Solo quando necessário.
5. Siga a conferência em DEPLOY-CLOUDFLARE.md. Antes de divulgar, verifique endereço, Instagram, preços e estoque com o responsável. O mapa usa o endereço do cardápio, Rua Dourado, 34, Eldorado, Diadema, SP. Teste os links em outro celular.

## Operação

- Na falta de conexão, o catálogo identifica a consulta e bloqueia novos pedidos até a reconexão.
- No Cloudflare, dinheiro e cartão são acertados na retirada. O sistema não processa pagamentos online. Tabacaria fica no inventário interno.
- O modo Solo vale para a equipe conectada ao mesmo banco. O caixa lista hoje e dias anteriores com movimento aberto. Exibe 25 vendas por página e permite exportar o movimento do dia selecionado em CSV.
- Se o movimento mudar antes de um fechamento, atualize os valores, confira as vendas e confirme de novo.

## Documentação anterior

As notas antigas de importação, estoque inicial e configuração Netlify/Supabase ficam como referência histórica. A integração Netlify é legada e aceita apenas dinheiro. A validação funcional desta entrega foi feita localmente com o Worker e dados de teste. Não houve publicação nem mudança na loja em produção.
