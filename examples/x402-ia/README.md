# Una IA de OpenAI que se paga por pregunta con x402

No necesitas cuenta en Kiba ni clave de OpenAI, ni clonar este repo: cada pregunta se paga sola
con USDC de prueba (Stellar testnet), no con dinero real.

Con Node 22 o superior, en una carpeta vacía:

```bash
curl -O https://raw.githubusercontent.com/CoKeFish/kiba/main/examples/x402-ia/ia.mjs
npm install @stellar/stellar-sdk @x402/fetch @x402/stellar
node ia.mjs "Hola, ¿qué es un micropago?"
```

La primera vez crea una billetera de prueba con 5 USDC y la guarda en `billetera.txt`. Para usar
otro modelo, escríbelo al final: `node ia.mjs "tu pregunta" terra` (`luna`, `terra`, `sol` o `astra`).

¿Ya tienes un cliente x402? Haz un POST con `{"prompt":"tu pregunta"}` a
`https://agent-openai.kiba.tools/service` (red `stellar:testnet`, USDC).

Es un servicio temporal: funciona hasta el 7 de enero de 2027.
