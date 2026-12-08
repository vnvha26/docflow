import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DocumentTypesController } from './document-types.controller';
import { DocumentTypesModule } from './document-types.module';

@Module({
  imports: [AuthModule, DocumentTypesModule],
  controllers: [DocumentTypesController],
})
export class DocumentTypesApiModule {}
