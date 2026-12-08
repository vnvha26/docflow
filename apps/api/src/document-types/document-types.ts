export type FieldKind = 'string' | 'date' | 'money' | 'integer' | 'enum';

export interface EnumOption { value: string; label: string }

export interface FieldDescriptor {
  key: string;
  label: string;
  kind: FieldKind;
  description: string;
  required?: boolean;
  maxLength?: number;
  min?: number;
  max?: number;
  enumValues?: readonly EnumOption[];
  currencyField?: string;
}

export interface FieldSchema { version: number; fields: readonly FieldDescriptor[] }

export interface DocumentTypeDefinition {
  code: string;
  name: string;
  hint: string;
  pathTemplate: string;
  sortOrder: number;
  schemaVersion: number;
  fieldSchema: FieldSchema;
}

export const OTHER_TYPE = 'OTHER';

const CURRENCIES: readonly EnumOption[] = [{ value: 'VND', label: 'VND' }, { value: 'USD', label: 'USD' }];

export const DOCUMENT_TYPES: readonly DocumentTypeDefinition[] = [
  {
    code: 'UTILITY_BILL',
    name: 'Hóa đơn tiện ích',
    hint: 'Hóa đơn hoặc thông báo cước điện, nước, internet, điện thoại, phí dịch vụ/quản lý chung cư; biên lai thu các khoản đó.',
    pathTemplate: 'Hóa đơn/{year}',
    sortOrder: 10,
    schemaVersion: 1,
    fieldSchema: {
      version: 1,
      fields: [
        {
          key: 'utilityKind', label: 'Loại dịch vụ', kind: 'enum', description: 'Loại dịch vụ của hóa đơn.',
          enumValues: [
            { value: 'ELECTRICITY', label: 'Điện' }, { value: 'WATER', label: 'Nước' }, { value: 'INTERNET', label: 'Internet' },
            { value: 'TELECOM', label: 'Viễn thông' }, { value: 'SERVICE_FEE', label: 'Phí dịch vụ/quản lý' }, { value: 'OTHER_UTILITY', label: 'Khác' },
          ],
        },
        { key: 'providerName', label: 'Đơn vị cung cấp', kind: 'string', maxLength: 200, description: 'Tên công ty hoặc đơn vị phát hành hóa đơn.' },
        { key: 'customerCode', label: 'Mã khách hàng', kind: 'string', maxLength: 100, description: 'Mã khách hàng, mã hợp đồng hoặc số thuê bao.' },
        { key: 'billingPeriod', label: 'Kỳ cước', kind: 'string', maxLength: 60, description: 'Kỳ tính cước, ví dụ 10/2026.' },
        { key: 'issueDate', label: 'Ngày lập', kind: 'date', description: 'Ngày lập hóa đơn.' },
        { key: 'dueDate', label: 'Hạn thanh toán', kind: 'date', description: 'Hạn cuối phải thanh toán.' },
        { key: 'totalAmount', label: 'Tổng tiền', kind: 'money', min: 0, currencyField: 'currency', description: 'Tổng số tiền phải thanh toán.' },
        { key: 'currency', label: 'Tiền tệ', kind: 'enum', enumValues: CURRENCIES, description: 'Đơn vị tiền tệ của số tiền.' },
        {
          key: 'paymentStatus', label: 'Tình trạng thanh toán', kind: 'enum', description: 'Hóa đơn đã thanh toán hay chưa.',
          enumValues: [{ value: 'UNPAID', label: 'Chưa thanh toán' }, { value: 'PAID', label: 'Đã thanh toán' }, { value: 'UNKNOWN', label: 'Không nêu rõ' }],
        },
      ],
    },
  },
  {
    code: 'RENTAL_CONTRACT',
    name: 'Hợp đồng thuê nhà',
    hint: 'Hợp đồng thuê nhà, căn hộ, phòng trọ hoặc mặt bằng giữa bên cho thuê và bên thuê; phụ lục gia hạn của hợp đồng đó.',
    pathTemplate: 'Hợp đồng/Thuê nhà/{year}',
    sortOrder: 20,
    schemaVersion: 1,
    fieldSchema: {
      version: 1,
      fields: [
        { key: 'landlordName', label: 'Bên cho thuê', kind: 'string', maxLength: 200, description: 'Tên bên cho thuê.' },
        { key: 'tenantName', label: 'Bên thuê', kind: 'string', maxLength: 200, description: 'Tên bên thuê.' },
        { key: 'propertyAddress', label: 'Địa chỉ thuê', kind: 'string', maxLength: 300, description: 'Địa chỉ nhà hoặc phòng cho thuê.' },
        { key: 'startDate', label: 'Ngày bắt đầu', kind: 'date', description: 'Ngày bắt đầu thuê.' },
        { key: 'endDate', label: 'Ngày hết hạn', kind: 'date', description: 'Ngày hợp đồng hết hạn.' },
        { key: 'monthlyRent', label: 'Giá thuê/tháng', kind: 'money', min: 0, currencyField: 'currency', description: 'Giá thuê mỗi tháng.' },
        { key: 'depositAmount', label: 'Tiền cọc', kind: 'money', min: 0, currencyField: 'currency', description: 'Tiền đặt cọc.' },
        { key: 'currency', label: 'Tiền tệ', kind: 'enum', enumValues: CURRENCIES, description: 'Đơn vị tiền tệ của các khoản tiền.' },
        { key: 'paymentDayOfMonth', label: 'Ngày đóng tiền', kind: 'integer', min: 1, max: 31, description: 'Ngày trong tháng phải đóng tiền thuê.' },
        { key: 'paymentCycleMonths', label: 'Chu kỳ đóng (tháng)', kind: 'integer', min: 1, max: 24, description: 'Mấy tháng đóng tiền một lần.' },
        { key: 'noticePeriodDays', label: 'Số ngày báo trước', kind: 'integer', min: 0, max: 365, description: 'Số ngày phải báo trước khi chấm dứt hoặc gia hạn.' },
      ],
    },
  },
  {
    code: 'WARRANTY_PURCHASE',
    name: 'Mua hàng & bảo hành',
    hint: 'Hóa đơn mua hàng, phiếu bảo hành, phiếu xuất kho hoặc đơn hàng của một sản phẩm/thiết bị đã mua.',
    pathTemplate: 'Bảo hành/{year}',
    sortOrder: 30,
    schemaVersion: 1,
    fieldSchema: {
      version: 1,
      fields: [
        { key: 'itemName', label: 'Sản phẩm', kind: 'string', maxLength: 200, description: 'Tên sản phẩm hoặc thiết bị.' },
        { key: 'sellerName', label: 'Nơi bán/bảo hành', kind: 'string', maxLength: 200, description: 'Cửa hàng bán hoặc hãng bảo hành.' },
        { key: 'modelOrSerial', label: 'Model/Serial', kind: 'string', maxLength: 120, description: 'Model, số serial hoặc IMEI.' },
        { key: 'invoiceNumber', label: 'Số hóa đơn', kind: 'string', maxLength: 100, description: 'Số hóa đơn hoặc mã đơn hàng.' },
        { key: 'purchaseDate', label: 'Ngày mua', kind: 'date', description: 'Ngày mua hoặc kích hoạt.' },
        { key: 'warrantyMonths', label: 'Bảo hành (tháng)', kind: 'integer', min: 1, max: 240, description: 'Thời hạn bảo hành tính theo tháng.' },
        { key: 'warrantyEndDate', label: 'Hết hạn bảo hành', kind: 'date', description: 'Ngày hết hạn bảo hành.' },
        { key: 'totalAmount', label: 'Giá mua', kind: 'money', min: 0, currencyField: 'currency', description: 'Giá mua.' },
        { key: 'currency', label: 'Tiền tệ', kind: 'enum', enumValues: CURRENCIES, description: 'Đơn vị tiền tệ của giá mua.' },
      ],
    },
  },
  {
    code: OTHER_TYPE,
    name: 'Tài liệu khác',
    hint: 'Mọi tài liệu không thuộc các loại trên: giáo trình, ghi chú, thư từ, giấy tờ cá nhân, tài liệu công việc…',
    pathTemplate: 'Khác',
    sortOrder: 99,
    schemaVersion: 1,
    fieldSchema: { version: 1, fields: [] },
  },
];
