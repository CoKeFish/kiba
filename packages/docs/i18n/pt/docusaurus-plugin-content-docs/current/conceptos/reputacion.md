---
title: "Pontuação de confiança"
description: "O que a pontuação de cada serviço mede, com quais dados é calculada e como conferi-la você mesmo na Stellar."
---

# Pontuação de confiança

No catálogo, cada serviço mostra **«Confiança N%»**. Esse número ordena o catálogo e também é visto pelos assistentes (Claude, Cursor) quando procuram um serviço.

Esta página explica o que ele mede, com quais dados é calculado e como você pode **recalculá-lo por conta própria**, sem confiar na Kiba.

## O que mede

A pontuação é a probabilidade de que uma chamada paga ao serviço **dê certo**, calculada com cautela. Ela vem de três perguntas:

| Pergunta | O que é contado |
|---|---|
| **Sem reclamação** | A chamada paga terminou sem um reembolso aprovado? |
| **Utilidade** | Quem pagou disse que o resultado serviu (polegar para cima ou para baixo)? |
| **Confiabilidade** | O serviço respondeu sem erro? |

Cada pergunta parte de uma média fixa (o que se supõe de um serviço sobre o qual não se sabe nada) e cada dado novo a desloca. De cada uma não se usa a média, e sim um **valor pessimista**: aquele que o serviço supera 9 vezes em cada 10. A pontuação é o produto dos três.

Por isso um serviço com poucas chamadas tem uma pontuação moderada mesmo que tudo tenha dado certo: ainda não há dados suficientes para ter certeza. A pontuação sobe à medida que mais clientes diferentes pagam e ficam satisfeitos.

:::note[O que você verá no catálogo]
- **Novo**: o serviço ainda tem menos de 3 chamadas pagas que contam.
- **Confiança N%**: a pontuação, com pelo menos 3 chamadas pagas.
- **Muitas falhas**: mais da metade das suas chamadas recentes falharam ou foram reembolsadas.
:::

## O que conta e o que não conta

- **Só contam as chamadas pagas.** Uma avaliação só vale se essa wallet pagou pelo menos uma chamada ao serviço nas últimas 12 semanas.
- **Uma avaliação por wallet.** Se você avaliar de novo, a nova substitui a anterior.
- **O recente pesa mais.** Contam as últimas 12 semanas, e cada dado pesa a metade depois de 30 dias.
- **Ninguém pesa demais.** Um mesmo cliente tem um peso máximo, faça quantas chamadas fizer, e pesa a metade na sua primeira semana com o serviço. Mil chamadas de uma única wallet não pesam mais do que três.
- **Quem publica não avalia a si mesmo.** Não contam a wallet que recebe pelo serviço nem as wallets que a Kiba identificou como ligadas a quem o publicou.
- **Um dono novo começa do zero.** Se o serviço muda de dono, não herda a pontuação do anterior.

A fórmula é uma só e é pública: o arquivo [`score.ts`](https://github.com/CoKeFish/kiba/blob/main/packages/gateway/src/score.ts) do repositório. É o mesmo código que o catálogo usa, não depende de mais nada e, com os mesmos dados, dá sempre o mesmo número.

## De onde vem cada dado

A Kiba não guarda esses dados apenas no seu banco: ela os escreve na **Stellar**, onde qualquer pessoa pode lê-los.

| Dado | Onde está | Quem escreve |
|---|---|---|
| Chamadas pagas por wallet e por semana | Contrato de uso da Kiba | A Kiba, em lotes, quando as chamadas são cobradas |
| Reembolsos aprovados | Contrato de uso da Kiba | A Kiba, ao aprovar cada reclamação |
| Avaliações (polegar para cima ou para baixo) | Stellar 8004, registro de reputação | **A wallet de quem avalia**, com a sua própria assinatura |
| Confiabilidade da semana | Stellar 8004, registro de reputação | A Kiba, uma vez por semana |
| Identidade do serviço e seu dono | Stellar 8004, registro de identidade | A wallet dona do serviço |

Contratos na **testnet** da Stellar:

| Contrato | Endereço |
|---|---|
| Contrato de uso da Kiba | `CAB6AANYKKMTEXTSG463CZTLW7ZXKGMDQOW4SFLPPXAYFE4SANCBX3LL` |
| Stellar 8004, identidade | `CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH` |
| Stellar 8004, reputação | `CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55` |
| Endereço com que a Kiba escreve | `GAJCSYRAPRSSPO3OSN2Q4RP2ZSCJQYNAJIB22S6ZTNAJPAAPEC6KP5GT` |

### O que a Kiba afirma, e não a rede

Dois dados são afirmações da Kiba, e convém saber disso:

- **A confiabilidade.** Uma chamada que falha não é cobrada, então não deixa nada na rede. A Kiba a mede e publica o resultado na Stellar 8004 uma vez por semana, junto com um documento público cuja impressão digital fica na transação. Você pode conferir que o número da pontuação é o que a Kiba publicou e que o documento não foi alterado depois, mas não a medição.
- **As wallets ligadas a quem publica.** Que a wallet dona não conta é uma regra pública e pode ser conferida. As demais wallets que a Kiba marca são uma decisão da Kiba: elas aparecem nos dados públicos do serviço para que se veja quais são.

## Os dados de um serviço

Cada serviço com pontuação tem um endereço público, sem login, com a pontuação e **os dados exatos** com que foi calculada:

```
https://api.kiba.tools/v1/reputation/<serviço>
```

Traz as wallets que pagaram (com suas chamadas e reembolsos por semana), as avaliações vigentes com a transação de cada uma, as wallets que não contam e a atestação de confiabilidade. Não traz e-mails nem contas da Kiba: só o que já é público na Stellar. A lista de serviços com pontuação está em `https://api.kiba.tools/v1/reputation`.

## Confira você mesmo

O repositório traz um programa que faz a conferência completa. Não precisa de chaves, conta nem banco de dados: ele só lê.

```bash
git clone https://github.com/CoKeFish/kiba.git
cd kiba && npm install
cd packages/gateway
npx tsx scripts/verificar-puntaje.mts <serviço>
```

Com `--todos` ele confere todos os serviços que têm pontuação. O programa mostra os resultados em espanhol.

O programa faz duas coisas separadas:

1. **Recalcula a pontuação** com a fórmula do repositório e os dados que a Kiba publica. Tem que dar o mesmo número.
2. **Compara cada dado com a Stellar**: a identidade e as chamadas pagas no contrato de uso, cada avaliação e a atestação de confiabilidade na Stellar 8004, e a data de cada uma na sua transação.

Os endereços dos contratos estão escritos no programa: ele não os pega do que a Kiba disser.

O que ele pode responder:

| Resultado | O que significa |
|---|---|
| **Coincide** | A fórmula dá a mesma pontuação e os dados estão na rede. |
| **No coincide** (não coincide) | Há uma diferença, e ele diz qual: por exemplo, chamadas que a rede não tem ou uma avaliação com outra data. |
| **Atrasado** | O que pôde ser comparado coincide, mas a rede tem dados mais novos. O catálogo é recalculado a cada poucos minutos; se depois disso continuar igual, conta como não coincidir. |
| **No se pudo verificar** (não foi possível verificar) | A rede não respondeu. Não diz nada sobre a pontuação: tente de novo. |

Se a Kiba deixasse de fora um polegar para baixo, inflasse as chamadas de um cliente ou mudasse a data de uma avaliação para que pese mais, o programa mostra.

## Avaliar sem passar pela Kiba

As avaliações ficam na Stellar 8004, não na Kiba. Você pode avaliar pelo painel ou pelo seu assistente, ou escrever diretamente no registro de reputação com a sua wallet. A Kiba lê o registro e conta a sua avaliação do mesmo jeito, com as mesmas regras (a sua wallet precisa ter pago o serviço).

Para contar, ela tem que vir no formato da Kiba: etiquetas `kiba` e `utilidad`, valor `100` (polegar para cima) ou `0` (polegar para baixo), sem decimais. Se você a revogar no registro, ela deixa de contar.

## Limites conhecidos

- A data de uma avaliação vem da sua transação. Se a Kiba encontrar uma avaliação direta quando a transação já não estiver à mão, ela a conta a partir da semana em que a viu, e o programa avisa.
- A pontuação é calculada por semanas inteiras (UTC): não muda durante a semana se não chegarem dados novos.
- Por enquanto tudo roda na testnet da Stellar.
