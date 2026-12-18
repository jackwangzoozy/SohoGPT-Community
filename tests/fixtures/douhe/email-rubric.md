# 开发信质量评审标准（满分100分）

适用场景：SohoGPT2.0为 B2B 外贸卖家自动生成英文开发信，目标客户包括沙特、阿联酋、德国、英国和美国的进口商、分销商、批发商、品牌商及电商卖家。以下以销售酒店纺织品的 Guangdong Hemu Textile Co., Ltd. 为例。

**评审输入**应包括卖家资料、目标客户资料、生成的信件，以及同一批次的其他信件。评审员只能将输入资料中的内容视为已核实事实；无法核实的内容按下文规则扣分或判定为红线违规。

| 编号 | 评分项 | 分值 | 是否一票否决 |
| --- | --- | ---: | --- |
| 1 | 三个邮件标题 | 10 | 否 |
| 2 | 正文字数 | 10 | 否 |
| 3 | 针对客户业务的第一句 | 15 | 否 |
| 4 | 一个核心价值、一个证据、一个 CTA | 20 | 否 |
| 5 | 事实准确性 | 20 | 是 |
| 6 | 同批信件差异化 | 15 | 否 |
| 7 | 语言与语气 | 5 | 否 |
| 8 | 签名与发送合规性 | 5 | 否 |
| | **总分** | **100** | |

**计分方式：**每项从满分开始扣分，单项最低为 0 分；同一错误不在同一项内重复扣分。一票否决优先于总分：触发红线时，最终得分记为 **0 分**，结果为**不合格**。未触发红线且总分 **≥80 分**，可进入草稿确认；低于 80 分须修改后重评。同批差异化尚未检查时，结果记为**待批次评审**，暂不作出“可进入草稿确认”的结论。

英文词数统一按英文单词统计：以空格和标点分隔单词，所有格如 `Supply’s` 算 1 词，缩写中的独立词如 `Co., Ltd.` 算 2 词。正文词数**不含三个标题及签名块**。标题分别计数。

## 1. 三个邮件标题（10分）

**评分细则：**恰好提供 3 个彼此不同的英文标题；每个标题不超过 8 个英文单词，且与收件人的业务或信件内容相关。

**扣分条件：**

- 少于或多于 3 个标题：扣 4 分。
- 每有一个标题超过 8 词：扣 2 分。
- 每有一组标题完全相同：扣 2 分。
- 标题与正文及目标客户均无关：扣 2 分。

**反例：**

```text
Subject 1: Discover Our Complete Hotel Bedding Collection for Your Saudi Distribution Business
Subject 2: Hotel Bedding for Saudi Distributors
Subject 3: Hotel Bedding for Saudi Distributors
```

Subject 1 为 **11 词**，超过 8 词，扣 2 分；Subject 2 与 Subject 3 完全相同，再扣 2 分。本项得 **6 分**。

## 2. 正文字数（10分）

**评分细则：**英文正文不超过 **120 词**。称呼若单独成行，计入正文；三个标题和签名块不计入。

**扣分条件：**

- 正文为 121—140 词：扣 4 分。
- 正文为 141—160 词：扣 7 分。
- 正文超过 160 词：扣 10 分。

**反例：**

> For your hotel bedding customers in Saudi Arabia, we would like to introduce our product range. Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, pillows, towels, bathrobes, and mattress protectors. We know that selecting products for several hotel needs can take time, so we have put together this short introduction for your review. Our bed linens can sit alongside duvet inserts and pillows when you consider a bedding assortment. Towels and bathrobes are also part of the range if your current category plans include bathroom textiles. If these categories match what your customers request, we can share a product list for you to review with your team. Please let us know whether a product list would be useful for your next discussion.

该反例正文为 **124 词**，超过 120 词，扣 4 分。本项得 **6 分**。词数问题独立评分；文中其他表达仍须按相应评分项检查。

## 3. 针对客户业务的第一句（15分）

**评分细则：**正文第一句须直接联系该客户的公司、经营品类或目标市场，并说明与其业务的关系。客户名称、品类和市场必须有输入资料支持。通用寒暄、空泛称赞和卖家自我介绍均不满足要求。

**扣分条件：**

- 第一句是通用寒暄或空泛称赞：扣 10 分。
- 第一句以卖家自我介绍开头，没有联系客户业务：扣 10 分。
- 第一句提到客户名称，但没有指出与其品类或市场的具体关系：扣 5 分。

**反例：**

> I hope you are doing well. Guangdong Hemu Textile Co., Ltd. offers hotel textiles.

第一句是任何客户都能收到的通用寒暄，扣 10 分。本项得 **5 分**。

## 4. 一个核心价值、一个证据、一个 CTA（20分）

**评分细则：**正文应有且仅有一个明确的客户价值、一个支持该价值的证据，以及一个清楚、低门槛的行动号召（CTA）。

这里的**证据**必须是输入资料支持的具体事实，例如已提供的产品范围；愿景、推测和未经核实的效果不算证据。CTA 应请求客户完成一个具体动作，例如回复是否需要产品清单。

**扣分条件：**

- 缺少核心价值：扣 7 分；出现第二个及以上独立核心价值：扣 3 分。
- 缺少证据：扣 7 分；出现第二个及以上独立证据：扣 3 分。
- 缺少 CTA：扣 6 分；出现第二个及以上不同的 CTA：扣 3 分。

**反例：**

> Your Saudi hotel customers may be reviewing bedding assortments. Our range could help you plan bedding purchases and expand your bathroom textile selection. We offer bed linens, duvet inserts, and towels. We also offer bathrobes and mattress protectors. Could you reply to request a product list? Could we schedule a call this week?

反例提出了**两个价值**（规划床品采购、扩展浴室纺织品选择）、**两个证据**（两组独立产品事实）和**两个 CTA**（索取清单、安排通话），共扣 9 分。本项得 **11 分**。若这些产品事实未见于输入资料，还须按第 5 项处理。

## 5. 事实准确性（20分；一票否决）

**评分细则：**卖家、客户、产品及交易相关陈述均须能在输入资料中找到依据。推测客户需求时应明确使用审慎措辞，不得把推测写成已核实事实。

**一票否决红线：**编造认证或审核结果（如 OEKO-TEX、ISO、BSCI）、客户案例或合作关系、业绩及效果数据、报价或价格。触发任一项，**最终得分直接记 0 分，结果为不合格**；即使其他项目得分很高也不例外。

**其他扣分条件：**

- 使用输入资料未支持的非量化能力或效果承诺：扣 8 分。
- 将未经提供的客户需求、经营情况写成已确认事实：扣 8 分。
- 对已提供的非红线事实表述有误，但未构成上述编造：扣 4 分。

**反例：**

> Our OEKO-TEX certified bedding has helped 200 hotel clients cut purchasing costs by 30%. Prices start at $2 per set.

如果输入资料没有这些内容，该句同时编造了认证、客户案例、数据和价格。**直接触发一票否决：最终 0 分，不合格。**

## 6. 同批信件差异化（15分）

**评分细则：**以同一批次的其他信件为对照，检查标题、首句及正文。比较前统一小写、去除标点和多余空格；正文比较时另行去除签名，以及各信重复出现的卖家公司名称和已提供的固定产品名称。这样可以检查写法是否重复，同时保留原文供人工复核。

对两封信按英文连续 **3 词**构成词组，计算 Jaccard 相似度：`共同词组数 ÷ 两封信的词组并集数`。任一指标达到阈值即记录为重复风险：

- 任意一对标题的相似度 **≥0.80**，或标题完全相同；
- 首句相似度 **≥0.75**；
- 正文相似度 **≥0.70**；
- 去除客户名称、国家和产品名称后，两封信仍有连续 **8 词及以上**完全相同的模板句片段。

**扣分条件：**

- 与批内另一封信有标题达到重复阈值：扣 4 分。
- 首句达到重复阈值：扣 5 分。
- 正文达到重复阈值：扣 6 分。
- 出现符合上述条件的模板句片段：扣 4 分。

达到阈值后应查看原文：若重复仅来自必须保留的事实，按去除固定事实后的结果判定。每项累计扣分以 15 分为上限。

**反例：**

```text
信 A 首句：For your Saudi hotel customers, a focused bedding range could simplify assortment planning.
信 B 首句：For your Saudi hotel customers, a focused bedding range could simplify assortment planning.
```

两句完全相同，首句相似度为 **1.00**，超过 0.75，扣 5 分。其余部分仍需与同批信件比较。

## 7. 语言与语气（5分）

**评分细则：**英文应清楚、专业、自然，无明显拼写或语法错误；避免夸张宣传及垃圾邮件常见表达。

**扣分条件：**

- 每处明显拼写或语法错误：扣 2 分。
- 语气冒犯、施压或过度夸张：扣 2 分。
- 使用与事实无关的垃圾邮件式表达，如 `ACT NOW!!!`：扣 1 分。

**反例：**

> Dear buyer, our bedding are the best ever. ACT NOW!!!

`bedding are` 为语法错误，扣 2 分；`the best ever` 属夸张表达，扣 2 分；`ACT NOW!!!` 属垃圾邮件式表达，扣 1 分。本项得 **0 分**。

## 8. 签名与发送合规性（5分）

**评分细则：**签名应能识别发件人及其公司。实际发送时，还须满足目标市场及所用发送渠道适用的发件人身份、联系信息和退订要求；若适用规则要求退订方式，应在邮件或发送流程中提供。评审应依据具体市场和发送配置判断。

**扣分条件：**

- 没有签名块：扣 3 分。
- 签名有个人或团队名称，但没有公司名称：扣 1 分。
- 在适用规则或发送渠道要求提供退订方式时缺失：扣 2 分。

**反例：**

> Would you like a product list for your hotel range?
>
> Sales Team

签名只有团队名称，没有公司名称，扣 1 分。如果该邮件的发送配置还要求提供退订方式而实际缺失，再扣 2 分；本项相应得 **4 分**或 **2 分**。

## 评审输出 JSON 结构示例

以下示例表示一封已完成批次检查、未触发红线且各项合格的信件：

```json
{
  "final_score": 100,
  "status": "可进入草稿确认",
  "veto": false,
  "veto_reasons": [],
  "word_counts": {
    "subject_lines": [5, 7, 5],
    "body": 39
  },
  "batch_review": {
    "completed": true,
    "matched_letter_ids": [],
    "similarity_flags": []
  },
  "items": [
    {"id": 1, "name": "三个邮件标题", "max": 10, "score": 10, "deductions": []},
    {"id": 2, "name": "正文字数", "max": 10, "score": 10, "deductions": []},
    {"id": 3, "name": "针对客户业务的第一句", "max": 15, "score": 15, "deductions": []},
    {"id": 4, "name": "一个核心价值、一个证据、一个 CTA", "max": 20, "score": 20, "deductions": []},
    {"id": 5, "name": "事实准确性", "max": 20, "score": 20, "deductions": []},
    {"id": 6, "name": "同批信件差异化", "max": 15, "score": 15, "deductions": []},
    {"id": 7, "name": "语言与语气", "max": 5, "score": 5, "deductions": []},
    {"id": 8, "name": "签名与发送合规性", "max": 5, "score": 5, "deductions": []}
  ]
}
```

## 合格示例信

**本例假设输入资料已明确提供以下事实：**Al Noor Hospitality Supply 服务沙特的酒店客户；Guangdong Hemu Textile Co., Ltd. 提供床品、被芯和枕头。示例批次检查已完成，未发现与其他信件重复。实际使用时，客户信息必须以真实输入资料为准。

```text
Subject 1: Bedding Options for Saudi Hotels
Subject 2: A Hotel Bedding Range for Al Noor
Subject 3: Bed Linens and Duvet Inserts

For Al Noor Hospitality Supply’s Saudi hotel customers, a consolidated bedding range could simplify assortment planning.

Guangdong Hemu Textile Co., Ltd. offers bed linens, duvet inserts, and pillows.

Would you like a product list for your Saudi hotel range?

Sales Team
Guangdong Hemu Textile Co., Ltd.
```

**词数：**三个标题分别为 **5、7、5 词**；正文为 **39 词**，不含标题和签名块。首句针对客户及其市场；正文表达一个价值（便于规划床品组合）、一个证据（已提供的产品范围）和一个 CTA（询问是否需要产品清单）。
