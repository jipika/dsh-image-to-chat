// dsh-image-to-chat — node half: no-op host entry so a cordis row can mount the
// browser bundle (same shape as dsh-toolbox). All behaviour lives in ./client.js,
// which the client module system serves to the Web GUI.
export const name = "dsh-image-to-chat";
export const inject = [];
export function apply() {
	console.log("[dsh-image-to-chat] host half mounted");
}
