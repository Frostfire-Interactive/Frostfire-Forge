import EventEmitter from "node:events";
export const listener = new EventEmitter();
// Many systems listen to the same event, the server tick above all: more than the ten Node takes for a leak.
listener.setMaxListeners(50);