export class VideoCommentDeliveryError extends Error {
  constructor(
    message: string,
    readonly unconfirmed: boolean
  ) {
    super(message);
  }
}
