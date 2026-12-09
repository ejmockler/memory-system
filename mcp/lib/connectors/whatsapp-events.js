// WhatsApp adapter preserves its public options and error labels.
import {watchSqliteInputs} from "./sqlite-events.js";
export function watchWhatsAppInputs(options) {
  return watchSqliteInputs({voiceEnabled:true,...options,sourceName:"whatsapp"});
}
