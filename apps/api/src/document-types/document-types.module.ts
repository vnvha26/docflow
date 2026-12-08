import { Module } from '@nestjs/common';
import { DocumentTypesService } from './document-types.service';

@Module({
  providers: [DocumentTypesService],
  exports: [DocumentTypesService],
})
export class DocumentTypesModule {}
