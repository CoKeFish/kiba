/**
 * Side-effect import para las pruebas del límite que hacen llamadas de punta a punta. Va justo
 * después de './_setup-env' y antes de importar nada de '../src/*': channel.ts lee esta variable
 * al cargarse.
 *
 * El depósito de estas pruebas es una fila en la base, sin contrato detrás. Con el umbral por
 * defecto (0,1 USD) el gateway intentaría cobrarle al contrato en segundo plano; con este valor
 * nunca llega a intentarlo.
 */
process.env.CHANNEL_SETTLE_THRESHOLD = '900000000000000';
