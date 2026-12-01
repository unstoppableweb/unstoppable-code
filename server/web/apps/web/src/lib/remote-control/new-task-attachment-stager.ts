import type { RemoteControlChatCloudAttachmentRef } from '@canopy/protocol/remote-control/shell';
import {
  deleteCloudAttachment,
  uploadCloudAttachment,
} from '@/lib/cloud-client/cloud-attachments';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

interface NewTaskAttachmentDelivery {
  userMessageId: string;
  attachments: RemoteControlChatCloudAttachmentRef[];
  files: readonly File[];
  sendStarted: boolean;
  sendSignature?: string;
  abort: AbortController;
  /** The connection a cloud task's files go over (CAN-6108). */
  webCore: WebCoreConnection | null;
}

export class RetryableNewTaskDeliveryError extends Error {}

export class NewTaskAttachmentStager {
  private readonly deliveries = new Map<string, NewTaskAttachmentDelivery>();

  constructor(private readonly createMessageId: () => string) {}

  async stage(args: {
    chatId: string;
    files: readonly File[];
    remote: boolean;
    webCore?: WebCoreConnection | null;
  }): Promise<NewTaskAttachmentDelivery> {
    const { chatId, files, remote } = args;
    // A remote task's files went through the Portal session, which is
    // retired (CAN-5986): there is none to stage them on.
    if (remote)
      throw new RetryableNewTaskDeliveryError(
        'Remote control is disconnected. Reconnect before attaching files.',
      );
    const previous = this.deliveries.get(chatId);
    if (
      previous &&
      previous.files.length === files.length &&
      previous.files.every((file, index) => file === files[index])
    )
      return previous;
    // A started send may already be committed with its lost response pending.
    // Keep its delivery and message id until the caller settles the outcome
    // (`forget`); a new identity here could deliver the prompt twice.
    if (previous?.sendStarted)
      throw new RetryableNewTaskDeliveryError(
        'Check the previous send in that chat before changing its files. Retry with the original files to check its result.',
      );
    if (previous) await this.discard(chatId, previous);
    const delivery: NewTaskAttachmentDelivery = {
      userMessageId: this.createMessageId(),
      attachments: [],
      files,
      sendStarted: false,
      abort: new AbortController(),
      webCore: args.webCore ?? null,
    };
    this.deliveries.set(chatId, delivery);
    try {
      for (const file of files) {
        const attachment = await uploadCloudAttachment({
          chatId,
          file,
          signal: delivery.abort.signal,
          webCore: delivery.webCore,
        });
        delivery.attachments.push(attachment);
        if (delivery.abort.signal.aborted)
          throw new Error('Attachment upload cancelled');
      }
      return delivery;
    } catch (error) {
      await this.discard(chatId, delivery);
      throw new RetryableNewTaskDeliveryError(
        error instanceof Error
          ? error.message
          : 'Unable to upload the saved task attachments.',
      );
    }
  }

  /** Discard every delivery whose send has not started. */
  discardUnsent(): void {
    for (const [chatId, delivery] of this.deliveries) {
      if (delivery.sendStarted) continue;
      void this.discard(chatId, delivery);
    }
  }

  forget(chatId: string): void {
    this.deliveries.delete(chatId);
  }

  private async discard(
    chatId: string,
    delivery: NewTaskAttachmentDelivery,
  ): Promise<void> {
    delivery.abort.abort();
    if (this.deliveries.get(chatId) === delivery)
      this.deliveries.delete(chatId);
    await Promise.all(
      delivery.attachments.map((attachment) =>
        deleteCloudAttachment({
          chatId,
          attachmentId: attachment.attachmentId,
          webCore: delivery.webCore,
        }).catch(() => undefined),
      ),
    );
  }
}
