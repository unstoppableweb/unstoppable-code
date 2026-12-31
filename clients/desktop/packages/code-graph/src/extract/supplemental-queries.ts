export const CANOPY_TS_SUPPLEMENTAL_QUERY = `
(type_alias_declaration name: (type_identifier) @name) @definition.type
(enum_declaration name: (identifier) @name) @definition.enum
`;

export const CANOPY_JSX_SUPPLEMENTAL_QUERY = `
(
  (variable_declarator
    name: (identifier) @name
    value: (call_expression
      function: [
        (identifier) @wrapper
        (member_expression property: (property_identifier) @wrapper)
      ])) @definition.function
  (#match? @name "^[A-Z]")
  (#match? @wrapper "^(memo|forwardRef|lazy)$")
)

(
  [
    (jsx_opening_element name: (identifier) @name)
    (jsx_self_closing_element name: (identifier) @name)
  ] @reference.jsx
  (#not-match? @name "^[a-z]")
)

[
  (jsx_opening_element
    name: (member_expression property: (property_identifier) @name))
  (jsx_self_closing_element
    name: (member_expression property: (property_identifier) @name))
] @reference.jsx
`;
