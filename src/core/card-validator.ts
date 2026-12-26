/**
 * Structural validator for Feishu Card 2.0 JSON payloads.
 * Catches schema violations (like `column_set.elements` or `behaviors` on form submit buttons)
 * at unit-test time before cards ever hit Feishu OpenAPI (`ErrCode 200621`).
 */
export function validateFeishuCard20(card: Record<string, unknown>): string[] {
  const errors: string[] = [];

  if (card.schema !== "2.0") {
    errors.push(`Expected schema="2.0", got ${String(card.schema)}`);
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(card), "utf8");
  if (serializedBytes > 30 * 1024) {
    errors.push(`Card JSON exceeds 30KB Feishu limit (${serializedBytes} bytes)`);
  }

  const body = card.body as Record<string, unknown> | undefined;
  if (!body || !Array.isArray(body.elements)) {
    errors.push("Missing body.elements array");
    return errors;
  }

  const visitElements = (
    elements: unknown[],
    path: string,
    ctx: {
      insideForm: boolean;
      insideColumnSet: boolean;
      insideCollapsible: boolean;
      formFieldNames: Set<string>;
    },
  ) => {
    elements.forEach((raw, idx) => {
      const nodePath = `${path}[${idx}]`;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        errors.push(`${nodePath}: element must be an object`);
        return;
      }
      const el = raw as Record<string, unknown>;
      const tag = String(el.tag ?? "");
      if (!tag) {
        errors.push(`${nodePath}: missing tag`);
        return;
      }

      if (tag === "column_set") {
        if ("elements" in el) {
          errors.push(`${nodePath}(column_set): forbidden property 'elements' (use 'columns')`);
        }
        if (!Array.isArray(el.columns) || el.columns.length === 0) {
          errors.push(`${nodePath}(column_set): must have non-empty 'columns' array`);
          return;
        }
        (el.columns as unknown[]).forEach((colRaw, cIdx) => {
          const colPath = `${nodePath}.columns[${cIdx}]`;
          if (!colRaw || typeof colRaw !== "object" || Array.isArray(colRaw)) {
            errors.push(`${colPath}: column must be an object`);
            return;
          }
          const col = colRaw as Record<string, unknown>;
          if (col.tag !== "column") {
            errors.push(`${colPath}: column_set child must have tag="column", got "${String(col.tag)}"`);
          }
          if (!Array.isArray(col.elements)) {
            errors.push(`${colPath}: column must have 'elements' array`);
            return;
          }
          visitElements(col.elements, `${colPath}.elements`, {
            ...ctx,
            insideColumnSet: true,
          });
        });
        return;
      }

      if (tag === "collapsible_panel") {
        if (!el.header || typeof el.header !== "object") {
          errors.push(`${nodePath}(collapsible_panel): missing header object`);
        }
        if (Array.isArray(el.elements)) {
          visitElements(el.elements, `${nodePath}.elements`, {
            ...ctx,
            insideCollapsible: true,
          });
        }
        return;
      }

      if (tag === "form") {
        if (ctx.insideForm) {
          errors.push(`${nodePath}(form): nested form is forbidden`);
        }
        if (ctx.insideCollapsible) {
          errors.push(`${nodePath}(form): form cannot be nested inside collapsible_panel`);
        }
        if (!Array.isArray(el.elements)) {
          errors.push(`${nodePath}(form): must have 'elements' array`);
          return;
        }
        visitElements(el.elements, `${nodePath}.elements`, {
          ...ctx,
          insideForm: true,
          formFieldNames: new Set<string>(),
        });
        return;
      }

      if (tag === "table" && (ctx.insideColumnSet || ctx.insideForm)) {
        errors.push(`${nodePath}(table): table cannot be nested inside column_set or form`);
      }

      if (ctx.insideForm && (tag === "checker" || tag === "input" || tag === "button")) {
        const fieldName = typeof el.name === "string" ? el.name.trim() : "";
        if (!fieldName) {
          errors.push(`${nodePath}(${tag}): interactive component inside form must have non-empty 'name'`);
        } else if (ctx.formFieldNames.has(fieldName)) {
          errors.push(`${nodePath}(${tag}): duplicate form field name '${fieldName}'`);
        } else {
          ctx.formFieldNames.add(fieldName);
        }
      }

      if (tag === "button") {
        const isFormSubmit = el.form_action_type === "submit";
        if (isFormSubmit && "behaviors" in el) {
          errors.push(
            `${nodePath}(button): form submit button must NOT define 'behaviors' in Feishu Card 2.0`,
          );
        }
        if (!isFormSubmit && !el.disabled && !Array.isArray(el.behaviors)) {
          errors.push(`${nodePath}(button): standalone active button must define 'behaviors'`);
        }
      }
    });
  };

  visitElements(body.elements, "body.elements", {
    insideForm: false,
    insideColumnSet: false,
    insideCollapsible: false,
    formFieldNames: new Set<string>(),
  });
  return errors;
}
