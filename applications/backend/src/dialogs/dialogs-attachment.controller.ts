import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import { AuthGuard } from '../auth/auth.guard.js';
import { AppError } from '../error/app.error.js';
import { ErrorResponseDto } from '../error/error.dto.js';
import { DialogsFiles } from './dialogs.files.js';
import type { UploadRequest } from './dialogs.multipart.js';
import type { StoredAttachment } from './dialogs.parts.js';
import { AttachmentMediaDto } from './dialogs.preview.dto.js';
import { DialogsPreviews } from './dialogs.previews.js';
import { DialogsService } from './dialogs.service.js';

@ApiTags('Dialogs')
@ApiBearerAuth()
@UseGuards(AuthGuard)
@ApiBadRequestResponse({ type: ErrorResponseDto })
@ApiNotFoundResponse({ type: ErrorResponseDto })
@ApiResponse({ status: 401, type: ErrorResponseDto })
@ApiResponse({ status: 403, type: ErrorResponseDto })
@ApiResponse({
  status: 416,
  type: ErrorResponseDto,
  headers: { 'Content-Range': { schema: { type: 'string' } } },
})
@ApiResponse({ status: 429, type: ErrorResponseDto })
@ApiResponse({ status: 500, type: ErrorResponseDto })
@ApiResponse({ status: 503, type: ErrorResponseDto })
@Controller('dialogs')
export class DialogsAttachmentController {
  constructor(
    private readonly dialogs: DialogsService,
    private readonly files: DialogsFiles,
    private readonly previews: DialogsPreviews,
  ) {}

  @Get(':dialog_id/messages/:message_id/attachments/:attachment_id/media')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'dialogsAttachmentMedia' })
  async media(
    @Req() req: UploadRequest,
    @Param('dialog_id', new ParseUUIDPipe()) dialog: string,
    @Param('message_id', new ParseUUIDPipe()) message: string,
    @Param('attachment_id', new ParseUUIDPipe()) attachment: string,
  ): Promise<AttachmentMediaDto> {
    const authorize = (): Promise<StoredAttachment> =>
      this.dialogs.attachment(
        req.user,
        dialog.toLowerCase(),
        message.toLowerCase(),
        attachment.toLowerCase(),
      );
    const result = await this.previews.describe(await authorize());

    await authorize();

    return result;
  }

  @Get(':dialog_id/messages/:message_id/attachments/:attachment_id/preview')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'dialogsAttachmentPreview' })
  @ApiResponse({
    status: 200,
    content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({ status: 409, type: ErrorResponseDto })
  async preview(
    @Req() req: UploadRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('dialog_id', new ParseUUIDPipe()) dialog: string,
    @Param('message_id', new ParseUUIDPipe()) message: string,
    @Param('attachment_id', new ParseUUIDPipe()) attachment: string,
  ): Promise<StreamableFile> {
    return this.image(req, res, dialog, message, attachment, 'thumbnail');
  }

  @Get(':dialog_id/messages/:message_id/attachments/:attachment_id/display')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'dialogsAttachmentDisplay' })
  @ApiResponse({
    status: 200,
    content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({ status: 409, type: ErrorResponseDto })
  async display(
    @Req() req: UploadRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('dialog_id', new ParseUUIDPipe()) dialog: string,
    @Param('message_id', new ParseUUIDPipe()) message: string,
    @Param('attachment_id', new ParseUUIDPipe()) attachment: string,
  ): Promise<StreamableFile> {
    return this.image(req, res, dialog, message, attachment, 'display');
  }

  private async image(
    req: UploadRequest,
    res: Response,
    dialog: string,
    message: string,
    attachment: string,
    variant: 'thumbnail' | 'display',
  ): Promise<StreamableFile> {
    const authorize = (): Promise<StoredAttachment> =>
      this.dialogs.attachment(
        req.user,
        dialog.toLowerCase(),
        message.toLowerCase(),
        attachment.toLowerCase(),
      );
    const item = await authorize();
    const release = this.previews.admit();

    res.once('finish', release);
    res.once('close', release);

    try {
      const body = await this.previews.resource(item, variant);
      const { length, fill } = body;

      try {
        await authorize();
      } catch (cause) {
        fill.bind(body)(0);

        throw cause;
      }

      res.set({
        'Content-Type': 'image/webp',
        'Content-Length': String(length),
        'Content-Disposition': 'inline; filename="preview.webp"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.once('finish', () => fill.bind(body)(0));
      res.once('close', () => fill.bind(body)(0));

      return new StreamableFile(body);
    } catch (cause) {
      release();

      throw cause;
    }
  }

  @Get(':dialog_id/messages/:message_id/attachments/:attachment_id')
  @ApiOperation({ operationId: 'dialogsAttachmentDownload' })
  @ApiHeader({ name: 'Range', required: false, schema: { type: 'string' } })
  @ApiHeader({ name: 'If-Range', required: false, schema: { type: 'string' } })
  @ApiResponse({
    status: 200,
    content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiResponse({
    status: 206,
    content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
  })
  async download(
    @Req() req: UploadRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('dialog_id', new ParseUUIDPipe()) rawDialog: string,
    @Param('message_id', new ParseUUIDPipe()) rawMessage: string,
    @Param('attachment_id', new ParseUUIDPipe()) rawAttachment: string,
  ): Promise<StreamableFile> {
    const id = rawDialog.toLowerCase();
    const messageId = rawMessage.toLowerCase();
    const attachmentId = rawAttachment.toLowerCase();
    const item = await this.dialogs.attachment(req.user, id, messageId, attachmentId);
    const { size } = item;

    try {
      const result = await this.files.open(
        item,
        req.headers.range,
        req.get('If-Range'),
        async (): Promise<void> => {
          await this.dialogs.attachment(req.user, id, messageId, attachmentId);
        },
      );

      const { status, headers, stream } = result;

      res.status(status);

      for (const [name, value] of Object.entries(headers)) {
        res.setHeader(name, value);
      }

      return new StreamableFile(stream);
    } catch (cause) {
      if (cause instanceof AppError && cause.status === 416) {
        res.setHeader('Content-Range', `bytes */${size}`);
      }

      throw cause;
    }
  }

  @Get(':dialog_id/messages/:message_id/attachments/:attachment_id/playback')
  @ApiOperation({ operationId: 'dialogsAttachmentPlayback' })
  @ApiHeader({ name: 'Range', required: false, schema: { type: 'string' } })
  @ApiHeader({ name: 'If-Range', required: false, schema: { type: 'string' } })
  @ApiResponse({
    status: 200,
    content: {
      'audio/mpeg': { schema: { type: 'string', format: 'binary' } },
      'video/mp4': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiResponse({
    status: 206,
    content: {
      'audio/mpeg': { schema: { type: 'string', format: 'binary' } },
      'video/mp4': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiResponse({ status: 409, type: ErrorResponseDto })
  async playback(
    @Req() req: UploadRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('dialog_id', new ParseUUIDPipe()) rawDialog: string,
    @Param('message_id', new ParseUUIDPipe()) rawMessage: string,
    @Param('attachment_id', new ParseUUIDPipe()) rawAttachment: string,
  ): Promise<StreamableFile> {
    const dialog = rawDialog.toLowerCase();
    const message = rawMessage.toLowerCase();
    const attachment = rawAttachment.toLowerCase();
    const authorize = async (): Promise<void> => {
      await this.dialogs.attachment(req.user, dialog, message, attachment);
    };
    const original = await this.dialogs.attachment(req.user, dialog, message, attachment);
    const { item, type } = await this.previews.playback(original);

    await authorize();

    try {
      const { status, headers, stream } = await this.files.open(
        item,
        req.headers.range,
        req.get('If-Range'),
        authorize,
      );

      res.status(status);

      for (const [name, value] of Object.entries(headers)) {
        res.setHeader(name, value);
      }

      res.setHeader('Content-Type', type);
      res.setHeader('Content-Disposition', 'inline');

      return new StreamableFile(stream);
    } catch (cause) {
      if (cause instanceof AppError && cause.status === 416) {
        res.setHeader('Content-Range', `bytes */${item.size}`);
      }

      throw cause;
    }
  }
}
