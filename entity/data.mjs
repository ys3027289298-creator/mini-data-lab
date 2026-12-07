
// 样本数据：七家真实公司，十二条单据，覆盖故事里的四种坑
// E1 三种后缀写法；E2/E3 名字相近但无关（两字 vs 十字）；E4 全称与简称；
// E5 括号；E6 全半角；E7 错别字（锦绣/锦锈）
export const records = [
  { id: 'r01', name: '晨曦贸易有限公司',             creditCode: 'C001', contact: '张三', phone: null,            address: '北京市海淀区' },
  { id: 'r02', name: '晨曦贸易有限责任公司',         creditCode: 'C001', contact: null,   phone: '010-12345678',  address: null },
  { id: 'r03', name: '晨曦贸易',                     creditCode: null,   contact: null,   phone: null,            address: null },
  { id: 'r04', name: '云帆',                         creditCode: 'C002', contact: '李四', phone: '13800000000',   address: '上海市' },
  { id: 'r05', name: '云帆启航网络信息技术有限公司', creditCode: 'C003', contact: '王五', phone: null,            address: '杭州市' },
  { id: 'r06', name: '星辰数据科技（北京）有限公司', creditCode: 'C004', contact: null,   phone: null,            address: '北京市' },
  { id: 'r07', name: '星河',                         creditCode: null,   contact: '赵六', phone: '010-99999999',  address: null },
  { id: 'r08', name: '恒远（集团）有限公司',         creditCode: 'C005', contact: '钱七', phone: null,            address: '广州市' },
  { id: 'r09', name: '宏远ＦＩＮＡＮＣＥ有限责任公司', creditCode: 'C006', contact: null,  phone: null,            address: '深圳市' },
  { id: 'r10', name: '宏远FINANCE',                  creditCode: null,   contact: '孙八', phone: null,            address: null },
  { id: 'r11', name: '锦绣文化传媒有限公司',         creditCode: 'C007', contact: '周九', phone: null,            address: '成都市' },
  { id: 'r12', name: '锦锈文化传媒',                 creditCode: null,   contact: null,   phone: null,            address: null },
];

// 真值：每条记录属于哪家公司
export const truth = {
  r01: 'E1', r02: 'E1', r03: 'E1',
  r04: 'E2',
  r05: 'E3',
  r06: 'E4', r07: 'E4',
  r08: 'E5',
  r09: 'E6', r10: 'E6',
  r11: 'E7', r12: 'E7',
};

// 运营维护的别名表：简称「星河」和全称「星辰数据科技」是同一个统一社会信用代码
export const aliasEntries = [
  ['星河', 'C004'],
];
