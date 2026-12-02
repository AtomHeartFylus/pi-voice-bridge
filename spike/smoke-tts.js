const { speak } = require('./tts.js');
const phrases = { normal: 'Buongiorno, questa è una prova della voce italiana.', numbers: 'Sono le ventitré e il numero è 42.', technical: 'Il percorso C:\\progetti contiene un file JSON.' };
const args = process.argv.slice(2);
if (args.length !== 5 || args[0] !== '--allow-playback' || args[1] !== '--voice' || !args[2] || args[3] !== '--phrase' || !Object.hasOwn(phrases, args[4])) {
  console.error('Usage: npm run smoke:tts -- --allow-playback --voice "VOICE NAME" --phrase normal|numbers|technical'); process.exitCode = 2;
} else {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  speak({voice:args[2], text:phrases[args[4]]}, {signal:controller.signal}).catch(() => { console.error('TTS interrupted or unavailable'); process.exitCode = 1; });
}
