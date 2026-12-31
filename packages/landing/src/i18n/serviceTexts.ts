/**
 * Nombre y descripción para mostrar de los servicios de Kiba. El identificador (`web-scraper`) y la
 * descripción del contrato no cambian. Son los mismos que usa el panel: `service_names` y
 * `service_descriptions` en packages/dashboard/src/i18n/locales/*.json. Al cambiar uno, se cambian
 * los dos.
 */
export type ServiceText = { name: string; description: string };

export const serviceTexts: Record<"en" | "es" | "pt", Record<string, ServiceText>> = {
  en: {
    "translator-pro": {
      name: "Translator",
      description: "Translates text between English, Spanish, Portuguese, French, German, Japanese and Chinese. Keeps names, numbers and line breaks. The price depends on the length of the text.",
    },
    "price-oracle": {
      name: "Crypto prices",
      description: "Demo: looks up the price of one or more cryptocurrencies. It answers with sample prices, not market prices.",
    },
    "yield-hunter": {
      name: "DeFi yield finder",
      description: "Demo: compares how much a token earns across DeFi protocols on Stellar. It uses sample data; don't base an investment on it.",
    },
    "risk-auditor": {
      name: "DeFi risk analysis",
      description: "Demo: gives a risk score to one or more DeFi protocols on Stellar and explains why. It uses sample data; it is not a real audit.",
    },
    "code-reviewer": {
      name: "Code reviewer",
      description: "Demo: looks for a few problematic patterns in your code and tells you which line they are on. It is a very basic check; it does not replace a real review.",
    },
    "web-scraper": {
      name: "Web page reader",
      description: "Reads a web page, including many your assistant can't open, and returns clean text or the data you ask for, such as prices or stock.",
    },
    "web-brief": {
      name: "Web page summary",
      description: "Summarizes a web page in your language and highlights its key facts. To do it, it hires and pays other Kiba services.",
    },
    "compara-precios": {
      name: "Price comparison",
      description: "Compares the price of a product at Éxito, Falabella and Alkosto (Colombia) and tells you where it is cheapest, with links. If a store doesn't respond, it uses a reference price and says so.",
    },
    "world-clock": {
      name: "World clock",
      description: "Tells you the time in any city and finds the best slot for a meeting between teams in different countries.",
    },
    "randomizer": {
      name: "Random draws and numbers",
      description: "Picks a random number, rolls dice, flips a coin, draws a winner from a list or shuffles it.",
    },
    "3d-generator": {
      name: "3D model maker",
      description: "Creates a 3D model from a text or a photo. It takes 1 to 3 minutes and you download it as GLB, FBX or OBJ.",
    },
    "music-generator": {
      name: "Music maker",
      description: "Creates a song of up to about 3 minutes, or a 30-second clip, from a text. With lyrics or instrumental only, as an MP3.",
    },
    "text-generator": {
      name: "Text writer",
      description: "Writes, summarizes, classifies or reasons about whatever you ask, with OpenAI models and without an account there. The price depends on the model and the length.",
    },
    "media-catalog": {
      name: "Licensed images and music",
      description: "Images, backgrounds and music clips from an independent creator for your videos, posts and apps. Each file has its own price and comes with a license.",
    },
    "andes-stock": {
      name: "Andes Stock",
      description: "Photos and music from Latin America, with a standard or extended license. Each file has its own price.",
    },
    "tipos-del-sur": {
      name: "Tipos del Sur",
      description: "Fonts for logos, menus, websites and games. Each one has its own price and license: desktop, desktop and web, or full.",
    },
  },
  es: {
    "translator-pro": {
      name: "Traductor",
      description: "Traduce textos entre español, inglés, portugués, francés, alemán, japonés y chino. Respeta nombres, números y saltos de línea. El precio depende del largo del texto.",
    },
    "price-oracle": {
      name: "Precios de criptomonedas",
      description: "Demostración: consulta el precio de una o varias criptomonedas. Responde con precios de ejemplo, no con los del mercado.",
    },
    "yield-hunter": {
      name: "Buscador de rendimientos DeFi",
      description: "Demostración: compara cuánto rinde un token en varios protocolos DeFi de Stellar. Usa datos de ejemplo; no sirve para decidir una inversión.",
    },
    "risk-auditor": {
      name: "Análisis de riesgo DeFi",
      description: "Demostración: da un puntaje de riesgo a uno o varios protocolos DeFi de Stellar y explica por qué. Usa datos de ejemplo; no es una auditoría real.",
    },
    "code-reviewer": {
      name: "Revisor de código",
      description: "Demostración: busca en tu código unos pocos patrones problemáticos y te dice en qué línea están. Es una revisión muy básica; no reemplaza una real.",
    },
    "web-scraper": {
      name: "Lector de páginas web",
      description: "Lee una página web, incluso muchas que tu asistente no puede abrir, y te devuelve el texto limpio o los datos que pidas, como precios o existencias.",
    },
    "web-brief": {
      name: "Resumen de páginas web",
      description: "Resume una página web en tu idioma y destaca sus datos clave. Para hacerlo contrata y paga a otros servicios de Kiba.",
    },
    "compara-precios": {
      name: "Comparador de precios",
      description: "Compara el precio de un producto en Éxito, Falabella y Alkosto (Colombia) y te dice dónde está más barato, con los enlaces. Si una tienda no responde, usa un precio de referencia y lo indica.",
    },
    "world-clock": {
      name: "Hora mundial",
      description: "Te dice la hora en cualquier ciudad y encuentra el mejor horario para una reunión entre equipos de distintos países.",
    },
    "randomizer": {
      name: "Sorteos y números al azar",
      description: "Elige un número al azar, lanza dados o una moneda, saca un ganador de una lista o la mezcla.",
    },
    "3d-generator": {
      name: "Creador de modelos 3D",
      description: "Crea un modelo 3D a partir de un texto o una foto. Tarda entre 1 y 3 minutos y lo descargas en GLB, FBX u OBJ.",
    },
    "music-generator": {
      name: "Creador de música",
      description: "Crea una canción de hasta unos 3 minutos, o un clip de 30 segundos, a partir de un texto. Con letra o solo instrumental, en MP3.",
    },
    "text-generator": {
      name: "Redactor de textos",
      description: "Redacta, resume, clasifica o razona sobre lo que le pidas, con modelos de OpenAI y sin tener cuenta allí. El precio depende del modelo y del largo.",
    },
    "media-catalog": {
      name: "Imágenes y música con licencia",
      description: "Imágenes, fondos y clips de música de un creador independiente para tus videos, publicaciones y apps. Cada archivo tiene su precio e incluye licencia.",
    },
    "andes-stock": {
      name: "Andes Stock",
      description: "Fotos y música de América Latina, con licencia estándar o ampliada. Cada archivo tiene su precio.",
    },
    "tipos-del-sur": {
      name: "Tipos del Sur",
      description: "Fuentes tipográficas para logos, menús, sitios web y juegos. Cada una tiene su precio y su licencia: escritorio, escritorio y web, o completa.",
    },
  },
  pt: {
    "translator-pro": {
      name: "Tradutor",
      description: "Traduz textos entre português, espanhol, inglês, francês, alemão, japonês e chinês. Mantém nomes, números e quebras de linha. O preço depende do tamanho do texto.",
    },
    "price-oracle": {
      name: "Preços de criptomoedas",
      description: "Demonstração: consulta o preço de uma ou várias criptomoedas. Responde com preços de exemplo, não com os do mercado.",
    },
    "yield-hunter": {
      name: "Buscador de rendimentos DeFi",
      description: "Demonstração: compara quanto um token rende em vários protocolos DeFi da Stellar. Usa dados de exemplo; não serve para decidir um investimento.",
    },
    "risk-auditor": {
      name: "Análise de risco DeFi",
      description: "Demonstração: dá uma nota de risco a um ou vários protocolos DeFi da Stellar e explica o motivo. Usa dados de exemplo; não é uma auditoria real.",
    },
    "code-reviewer": {
      name: "Revisor de código",
      description: "Demonstração: procura no seu código alguns poucos padrões problemáticos e diz em que linha estão. É uma revisão muito básica; não substitui uma real.",
    },
    "web-scraper": {
      name: "Leitor de páginas web",
      description: "Lê uma página web, inclusive muitas que seu assistente não consegue abrir, e devolve o texto limpo ou os dados que você pedir, como preços ou estoque.",
    },
    "web-brief": {
      name: "Resumo de páginas web",
      description: "Resume uma página web no seu idioma e destaca os dados principais. Para isso, contrata e paga outros serviços da Kiba.",
    },
    "compara-precios": {
      name: "Comparador de preços",
      description: "Compara o preço de um produto na Éxito, na Falabella e na Alkosto (Colômbia) e diz onde está mais barato, com os links. Se uma loja não responder, usa um preço de referência e avisa.",
    },
    "world-clock": {
      name: "Hora mundial",
      description: "Diz a hora em qualquer cidade e encontra o melhor horário para uma reunião entre equipes de países diferentes.",
    },
    "randomizer": {
      name: "Sorteios e números aleatórios",
      description: "Escolhe um número aleatório, lança dados ou uma moeda, sorteia um ganhador de uma lista ou a embaralha.",
    },
    "3d-generator": {
      name: "Criador de modelos 3D",
      description: "Cria um modelo 3D a partir de um texto ou de uma foto. Leva de 1 a 3 minutos e você baixa em GLB, FBX ou OBJ.",
    },
    "music-generator": {
      name: "Criador de música",
      description: "Cria uma música de até uns 3 minutos, ou um clipe de 30 segundos, a partir de um texto. Com letra ou só instrumental, em MP3.",
    },
    "text-generator": {
      name: "Redator de textos",
      description: "Escreve, resume, classifica ou raciocina sobre o que você pedir, com modelos da OpenAI e sem precisar de conta lá. O preço depende do modelo e do tamanho.",
    },
    "media-catalog": {
      name: "Imagens e música com licença",
      description: "Imagens, fundos e clipes de música de um criador independente para seus vídeos, publicações e apps. Cada arquivo tem seu preço e inclui licença.",
    },
    "andes-stock": {
      name: "Andes Stock",
      description: "Fotos e música da América Latina, com licença padrão ou estendida. Cada arquivo tem seu preço.",
    },
    "tipos-del-sur": {
      name: "Tipos del Sur",
      description: "Fontes para logotipos, cardápios, sites e jogos. Cada uma tem seu preço e sua licença: desktop, desktop e web, ou completa.",
    },
  },
};
