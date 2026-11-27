import {
  Controller,
  Get,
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
  ) {}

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
}
