import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AttachmentMediaDto {
  @ApiProperty({ enum: ['file', 'image', 'pdf', 'video', 'audio'] }) kind!:
    'file' | 'image' | 'pdf' | 'video' | 'audio';
  @ApiProperty({ enum: ['processing', 'ready', 'failed', 'unsupported'] }) state!:
    'processing' | 'ready' | 'failed' | 'unsupported';
  @ApiPropertyOptional({ type: 'number', minimum: 0, maximum: 86400 }) duration?: number;
  @ApiPropertyOptional({ type: Boolean }) playable?: boolean;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 16777216 }) playback_size?: number;
  @ApiPropertyOptional({ enum: ['audio/mpeg', 'video/mp4'] }) playback_type?:
    'audio/mpeg' | 'video/mp4';
  @ApiPropertyOptional({
    type: 'array',
    minItems: 64,
    maxItems: 64,
    items: { type: 'integer', minimum: 0, maximum: 255 },
  })
  waveform?: number[];
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 2560 }) width?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 2560 }) height?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 4194304 }) thumbnail_size?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 4194304 }) display_size?: number;
}
