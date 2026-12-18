import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const core = runInNewContext(readFileSync("public/engines/accounting-core.js", "utf8") + "\nLarsaAcctCore;");

test("money conversions and fee reversals round exact decimal products symmetrically", () => {
  assert.equal(core.snapshot(445325.91, "USD", 1507.50).amount_iqd, 671328809.33);
  assert.equal(core.snapshot(-445325.91, "USD", 1507.50).amount_iqd, -671328809.33);
  assert.equal(core.snapshot(1005, "IQD", 1000).amount_usd, 1.01);
  assert.equal(core.moneyProduct(5e-7, 1e4), 0.01);
  assert.equal(core.moneyProduct(1.004999999, 1), 1);
  const refunds = core.computeRefund([{
    id: "usd", currency: "USD", amount_iqd: 1200000000, fee_iqd: 800000000,
    fee_rate: 0.25, exchange_rate: 1507.5, fee_method: "percentage",
    fee_treatment: "larsa_revenue",
  }], 0, 671328809.33, 0);
  assert.equal(refunds.refundable_fee_iqd, core.moneyProduct(111331.48, 1507.5));
});

// Exercise the actual TSX with the same server-renderer as the app, with
// no account session, external requests or changes to the user's clock.
const source = ts.createSourceFile("page.tsx", readFileSync("app/page.tsx", "utf8"), ts.ScriptTarget.Latest, true);
const names = ["dateInputValue","withinDates","convertLedgerAmount","payrollCompanyCostUsd","payDate","payRangeDates","SalesCommissions"];
const included = source.statements.filter(s => ts.isFunctionDeclaration(s) && names.includes(s.name?.text));
assert.equal(included.length, names.length);
const code = ts.transpileModule(included.map(s => s.getText(source)).join("\n"), {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText;
class June15 extends Date {
  constructor(...args) { super(...(args.length ? args : ["2026-06-15T10:00:00Z"])); }
}
const deps = {
  React, Date: June15, useState: React.useState, scopedUsers: (v,u) => u,
  isAdmin: v => !!v.admin, maxScopeOf: () => "team", hasItemPermission: () => true, SALES_ITEM: {},
  ...Object.fromEntries(["FileSpreadsheet","Search","CircleDollarSign","CheckCircle2","WalletCards","BadgeDollarSign"].map(icon => [icon, () => null])),
};
const { payDate, payRangeDates, SalesCommissions } = new Function(...Object.keys(deps),
  code + "\nreturn {payDate,payRangeDates,SalesCommissions}")( ...Object.values(deps));

test("pay calendar dates stay local in Baghdad and Chicago", () => {
  const old = process.env.TZ;
  try {
    for (const zone of ["Asia/Baghdad", "America/Chicago"]) {
      process.env.TZ = zone;
      assert.deepEqual(payRangeDates("this-month"), {from:"2026-06-01",to:"2026-06-30"});
      assert.deepEqual(payRangeDates("last-month"), {from:"2026-05-01",to:"2026-05-31"});
      assert.deepEqual(payRangeDates("year"), {from:"2026-01-01",to:"2026-12-31"});
      assert.equal(payDate("2026-07-01"), "01 Jul 2026");
    }
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

test("commission report groups pay once, retains scoped names and ignores canceled entries", () => {
  const commissions = ["Approved","Reversed","void","Rejected","Canceled"].map(status =>
    ({person:" WORKER  ONE ",status,date:"2026-06-01",due:100,paid:0}));
  const payroll = [{employee:"Worker One",employeeId:"1",status:"Paid",currency:"USD",totalCompanyCost:1000,payDate:"2026-06-01"}];
  const props = {
    users:[{name:"Worker One"}], commissions, payroll, accountingRate:1310, viewer:{admin:true},
  };
  for (const admin of [true,false]) {
    const out = renderToStaticMarkup(React.createElement(SalesCommissions,{...props,viewer:{admin}}));
    assert.match(out, /\$1,100\.00/);
    assert.equal((out.match(/<tbody>([\s\S]+?)<\/tbody>/)?.[1].match(/<tr/g)||[]).length,1);
  }
  const outside = renderToStaticMarkup(React.createElement(SalesCommissions,{...props,users:[],viewer:{}}));
  assert.doesNotMatch(outside, /Worker One|\$1,100\.00/);
});
