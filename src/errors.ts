/** The run cannot authenticate (a credential env var is unset or was rejected): report it, never score it. */
export class BlockedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BlockedError";
	}
}
