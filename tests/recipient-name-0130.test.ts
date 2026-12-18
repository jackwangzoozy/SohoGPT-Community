import { test } from "node:test";
import assert from "node:assert/strict";
import { emailKind, excludedMailboxReason, junkMailboxReason, sharedMailbox } from "../lib/email-kind";
import { companyishName, greetingNameFor, nameMailboxVerdict, nameMismatchesMailbox, recipientNameFor } from "../lib/recipient-name";

/**
 * 0130：姓名 ↔ 信箱对应。
 * 全部样本取自 2026-12-05 生产库与已发信复盘，不是编的例子。
 */

test("信箱主人能对上：保留人名", () => {
  assert.equal(nameMailboxVerdict("debbie@client102.test", "Debbie"), "match");
  assert.equal(nameMailboxVerdict("jessica.moreland@client078.test", "Jessica Moreland"), "match");
  assert.equal(nameMailboxVerdict("mdrake@client042.test", "Monica Drake"), "match", "名首字母 + 姓");
  assert.equal(nameMailboxVerdict("bfielder@client014.test", "Brian Fielder"), "match");
  assert.equal(nameMailboxVerdict("dan@client080.test", "Daniel Park"), "match", "名是前缀");
  assert.equal(nameMailboxVerdict("nick@client082.test", "Nicholas Carter"), "match", "差一个字母的昵称");
  assert.equal(nameMailboxVerdict("brianfrost@client046.test", "Brian Frost"), "match", "整串全名");
  assert.equal(nameMailboxVerdict("jose@acme.es", "José Álvarez"), "match", "重音字母");
  assert.equal(nameMailboxVerdict("starling@client041.test", "NABIL STARLING"), "match", "全大写");
});

test("姓名和地址无关：判 mismatch（改回团队称呼）", () => {
  // 模拟测试场景
  assert.equal(nameMailboxVerdict("tmeadow@client014.test", "Ashley Cloud"), "mismatch");
  assert.equal(nameMailboxVerdict("lk@client022.test", "Eric Jones"), "mismatch");
  // `jdoe@` 现在在地址层就被判成占位符（emailKind → generic），根本到不了写信那一步；
  // 这里单独确认「地址被拦」这件事，见下面「模板占位地址」那条。
  assert.ok(excludedMailboxReason("jdoe@client046.test"));
  // 同形态的其它样本
  assert.equal(nameMailboxVerdict("glendale@client080.test", "Daniel Park"), "mismatch", "门店别名不是人名");
  assert.equal(nameMailboxVerdict("sampleuser@gmail.com", "Nancy North"), "mismatch", "店名缩写 + 城市");
  assert.equal(nameMailboxVerdict("sophia@client069.test", "Magda West"), "mismatch");
  assert.equal(nameMailboxVerdict("jane@client101.test", "Jeff Lake Brook"), "mismatch");
  assert.equal(nameMailboxVerdict("bryan@client044.test", "Dale Harbor"), "mismatch");
  assert.equal(nameMailboxVerdict("epi@client021.test", "Brian Dale"), "mismatch", "公司缩写");
  assert.equal(nameMailboxVerdict("simrac@client029.test", "RAJU RIVER"), "mismatch");
});

test("判断不了就不动：公共/部门信箱与没有姓名", () => {
  assert.equal(nameMailboxVerdict("info@client024.test", "Anthony Morgan"), "unknown", "公共信箱由 sharedMailbox 那条规则管");
  assert.equal(nameMailboxVerdict("wholesale@client068.test", "James Harper"), "unknown");
  assert.equal(nameMailboxVerdict("debbie@client102.test", ""), "unknown");
  assert.equal(nameMailboxVerdict("debbie@client102.test", "   "), "unknown");
});

test("inside.sales@ 这类复合信箱按部门处理（0130 补的段判断）", () => {
  assert.equal(emailKind("inside.sales@client026.test"), "department");
  assert.equal(sharedMailbox("inside.sales@client026.test"), true);
  assert.equal(emailKind("at.hello@client064.test"), "generic");
  assert.equal(emailKind("mary.jones@acme.com"), "personal", "正常个人信箱不受影响");
  assert.equal(emailKind("jessica.moreland@client078.test"), "personal");
});

test("公司名 / 部门名不是人名", () => {
  assert.equal(companyishName("Purchasing Department"), true);
  assert.equal(companyishName("SUMMIT ANIMAL HOSPITAL"), true);
  assert.equal(companyishName("Royal Pets"), true);
  assert.equal(companyishName("Silver Farm Supply Of Brookfield"), true);
  assert.equal(companyishName("Jessica Moreland"), false);
  assert.equal(companyishName("Debbie"), false);
  assert.equal(companyishName("NABIL STARLING"), false);
  assert.equal(greetingNameFor("sampleuser@gmail.com", "Purchasing Department"), "");
});

test("greetingNameFor：只有对得上才给姓名", () => {
  assert.equal(greetingNameFor("debbie@client102.test", "Debbie"), "Debbie");
  assert.equal(greetingNameFor("tmeadow@client014.test", "Ashley Cloud"), "");
  assert.equal(greetingNameFor("jdoe@client046.test", "Brian Frost"), "");
  assert.equal(greetingNameFor("info@client079.test", "Holli Avery"), "");
});

test("recipientNameFor：从背调联系人里挑对得上这个信箱的那个", () => {
  const contacts = [{ email: "tmeadow@client014.test" }, { name: "Ashley Cloud" }, { name: "Tom Meadow" }];
  assert.equal(recipientNameFor("tmeadow@client014.test", contacts), "Tom Meadow");
  assert.equal(recipientNameFor("tmeadow@client014.test", [{ name: "Ashley Cloud" }]), "", "只有别人的名字时回落到团队称呼");
  assert.equal(recipientNameFor("debbie@client102.test", [{ name: "Mark" }, { name: "Debbie" }]), "Debbie");
  assert.equal(recipientNameFor("debbie@client102.test", []), "");
});

test("待确认页的「错名」标记", () => {
  // ① 档案姓名对不上地址，且 ② 信里写的名首字母在本地部分找不到 —— 两条都成立才标
  assert.equal(nameMismatchesMailbox("tmeadow@client014.test", "Ashley", "Ashley Cloud"), true);
  assert.equal(nameMismatchesMailbox("glendale@client080.test", "Daniel", "Daniel Park"), true);
  assert.equal(nameMismatchesMailbox("lk@client022.test", "Eric", "Eric Jones"), true);
  // 本地部分只含姓：mdrake@ + Monica Drake 是对得上的，不能标
  assert.equal(nameMismatchesMailbox("mdrake@client042.test", "Monica", "Monica Drake"), false);
  assert.equal(nameMismatchesMailbox("acedar@client075.test", "Ailedys", "Ailedys Cedar"), false);
  // 档案记的是别的同事，但信里用的名就是这个信箱的主人（shannon@ 写 Shannon）—— 不标
  assert.equal(nameMismatchesMailbox("shannon@client097.test", "Shannon", "Monica Drake"), false);
  assert.equal(nameMismatchesMailbox("debbie@client102.test", "Debbie", "Debbie"), false);
  assert.equal(nameMismatchesMailbox("info@client079.test", "Holli", "Holli Avery"), false, "公共信箱由「点名」那条标");
  assert.equal(nameMismatchesMailbox("tmeadow@client014.test", "", "Ashley Cloud"), false, "没点名就不标");
  assert.equal(nameMismatchesMailbox("tmeadow@client014.test", "Ashley", ""), false, "没有档案姓名时判断不了，不打扰");
});

test("模板占位地址直接拦下，不再进候选", () => {
  for (const address of ["jdoe@client046.test", "johndoe@client088.test", "jane.doe@xdemo.test", "flast@client043.test", "first.last@client054.test", "firstname.lastname@acme.com", "f.last@acme.com", "last_first@acme.com"]) {
    assert.ok(junkMailboxReason(address), address + " 应该被拦");
    assert.ok(excludedMailboxReason(address), address + " 应该被排除");
  }
  // 正常地址不能被误拦
  for (const address of ["debbie@client102.test", "jessica.moreland@client078.test", "sarah.first@acme.com", "lastrada@acme.com", "mdrake@client042.test"]) {
    assert.equal(junkMailboxReason(address), "", address + " 不该被拦");
  }
});
