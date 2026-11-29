import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { DevicesModule } from '../devices/devices.module.js';
import { GroupsModule } from '../groups/groups.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { DialogsController } from './dialogs.controller.js';
import { DialogsCrypto } from './dialogs.crypto.js';
import { DialogsEvents } from './dialogs.events.js';
import { DialogsFiles } from './dialogs.files.js';
import { DialogsLimits } from './dialogs.limits.js';
import { DialogsMultipart } from './dialogs.multipart.js';
import { DialogsPreviews } from './dialogs.previews.js';
import { DialogsService } from './dialogs.service.js';
import { DialogsAttachmentController } from './dialogs-attachment.controller.js';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    GroupsModule,
    DevicesModule,
    StorageModule.forFeature('dialogs', { maxFileSizeBytes: 4194304 }),
  ],
  controllers: [DialogsController, DialogsAttachmentController],
  providers: [
    DialogsFiles,
    DialogsPreviews,
    DialogsMultipart,
    DialogsService,
    DialogsCrypto,
    DialogsLimits,
    DialogsEvents,
  ],
  exports: [DialogsService, DialogsEvents],
})
export class DialogsModule {}
