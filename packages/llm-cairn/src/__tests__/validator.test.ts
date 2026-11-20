import { describe, it, expect, beforeEach } from "vitest";
import { JsonValidator } from "../validation/validator.js";

describe("JsonValidator", () => {
  let validator: JsonValidator;

  beforeEach(() => {
    validator = new JsonValidator();
  });

  describe("validate", () => {
    const simpleSchema = {
      type: "object",
      properties: {
        name: { type: "string" },
        age: { type: "integer", minimum: 0 },
      },
      required: ["name"],
      additionalProperties: false,
    };

    it("returns ok:true for valid data", () => {
      const result = validator.validate(simpleSchema, {
        name: "John",
        age: 30,
      });

      expect(result.ok).toBe(true);
    });

    it("returns ok:true when optional fields are missing", () => {
      const result = validator.validate(simpleSchema, {
        name: "John",
      });

      expect(result.ok).toBe(true);
    });

    it("returns ok:false when required field is missing", () => {
      const result = validator.validate(simpleSchema, {
        age: 30,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.length).toBeGreaterThan(0);
        expect(result.errors.some((e) => e.includes("name") || e.includes("required"))).toBe(true);
      }
    });

    it("returns ok:false for invalid type", () => {
      const result = validator.validate(simpleSchema, {
        name: 123, // should be string
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.length).toBeGreaterThan(0);
      }
    });

    it("returns ok:false when value violates constraints", () => {
      const result = validator.validate(simpleSchema, {
        name: "John",
        age: -5, // minimum is 0
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes("age") || e.includes("minimum"))).toBe(true);
      }
    });

    it("returns ok:false for additional properties when not allowed", () => {
      const result = validator.validate(simpleSchema, {
        name: "John",
        extra: "field",
      });

      expect(result.ok).toBe(false);
    });

    describe("nested objects", () => {
      const nestedSchema = {
        type: "object",
        properties: {
          user: {
            type: "object",
            properties: {
              name: { type: "string" },
              email: { type: "string", format: "email" },
            },
            required: ["name", "email"],
          },
        },
        required: ["user"],
      };

      it("validates nested objects correctly", () => {
        const result = validator.validate(nestedSchema, {
          user: {
            name: "John",
            email: "john@example.com",
          },
        });

        expect(result.ok).toBe(true);
      });

      it("returns errors for invalid nested fields", () => {
        const result = validator.validate(nestedSchema, {
          user: {
            name: "John",
            email: "not-an-email",
          },
        });

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.errors.some((e) => e.includes("email") || e.includes("format"))).toBe(true);
        }
      });
    });

    describe("arrays", () => {
      const arraySchema = {
        type: "object",
        properties: {
          tags: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
          },
        },
        required: ["tags"],
      };

      it("validates arrays correctly", () => {
        const result = validator.validate(arraySchema, {
          tags: ["a", "b", "c"],
        });

        expect(result.ok).toBe(true);
      });

      it("returns error for empty array when minItems > 0", () => {
        const result = validator.validate(arraySchema, {
          tags: [],
        });

        expect(result.ok).toBe(false);
      });

      it("returns error for invalid array items", () => {
        const result = validator.validate(arraySchema, {
          tags: ["a", 123, "c"],
        });

        expect(result.ok).toBe(false);
      });
    });

    describe("complex composite schemas", () => {
      const projectSchema = {
        type: "object",
        properties: {
          project: {
            type: "object",
            properties: {
              name: { type: "string" },
              objective: { type: "string" },
            },
            required: ["name", "objective"],
          },
          audience: {
            type: "array",
            items: { type: "string" },
          },
        },
        required: ["project"],
      };

      it("validates a nested project+audience schema", () => {
        const result = validator.validate(projectSchema, {
          project: {
            name: "Brand Refresh",
            objective: "Modernize the brand identity",
          },
          audience: ["millennials", "gen-z"],
        });

        expect(result.ok).toBe(true);
      });

      const nestedRequiredArraySchema = {
        type: "object",
        properties: {
          strategy: {
            type: "object",
            properties: {
              name: { type: "string" },
              market: { type: "string" },
              setup_rules: { type: "array", items: { type: "string" } },
              entry_rules: { type: "array", items: { type: "string" } },
              exit_rules: { type: "array", items: { type: "string" } },
            },
            required: ["name", "market", "setup_rules", "entry_rules", "exit_rules"],
          },
          risk: {
            type: "object",
            properties: {
              risk_per_trade: { type: "string" },
            },
            required: ["risk_per_trade"],
          },
        },
        required: ["strategy", "risk"],
      };

      it("validates a deeply-nested schema with required arrays", () => {
        const result = validator.validate(nestedRequiredArraySchema, {
          strategy: {
            name: "Momentum Breakout",
            market: "ES Futures",
            setup_rules: ["Wait for consolidation", "Volume spike"],
            entry_rules: ["Break above resistance"],
            exit_rules: ["Trail stop 2 ATR"],
          },
          risk: {
            risk_per_trade: "1%",
          },
        });

        expect(result.ok).toBe(true);
      });
    });
  });
});
