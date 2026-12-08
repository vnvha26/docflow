import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AccessTokenGuard, AuthOriginGuard } from '../auth/auth.guards';
import { DocumentTypesService, DocumentTypeView } from './document-types.service';

const fieldSchema = {
  type: 'object',
  properties: {
    key: { type: 'string' }, label: { type: 'string' }, kind: { type: 'string', enum: ['string', 'date', 'money', 'integer', 'enum'] },
    description: { type: 'string' }, required: { type: 'boolean' }, maxLength: { type: 'integer' }, min: { type: 'number' }, max: { type: 'number' },
    enumValues: { type: 'array', items: { type: 'object', properties: { value: { type: 'string' }, label: { type: 'string' } } } },
    currencyField: { type: 'string' },
  },
};

@ApiTags('Document types')
@ApiBearerAuth()
@ApiUnauthorizedResponse()
@Controller('document-types')
@UseGuards(AuthOriginGuard, AccessTokenGuard)
export class DocumentTypesController {
  constructor(@Inject(DocumentTypesService) private readonly types: DocumentTypesService) {}

  @Get()
  @ApiOperation({ summary: 'Các loại tài liệu nghiệp vụ đang dùng (hóa đơn, hợp đồng thuê nhà…) cùng bộ trường của từng loại.' })
  @ApiOkResponse({
    schema: {
      type: 'array',
      items: {
        type: 'object',
        properties: { code: { type: 'string' }, name: { type: 'string' }, schemaVersion: { type: 'integer' }, fields: { type: 'array', items: fieldSchema } },
      },
    },
  })
  list(): Promise<DocumentTypeView[]> {
    return this.types.list();
  }
}
