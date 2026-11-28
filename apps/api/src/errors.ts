/** An error whose message is safe to show to an authenticated administrator. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export const conflict = (message: string) => new HttpError(409, message);
export const notFound = (message = "Not found") => new HttpError(404, message);
