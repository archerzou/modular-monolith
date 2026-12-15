export const ErrorType = {
  Failure: 0,
  Validation: 1,
  Problem: 2,
  NotFound: 3,
  Conflict: 4,
} as const;

export type ErrorTypeValue = (typeof ErrorType)[keyof typeof ErrorType];

export interface DomainError {
  readonly code: string;
  readonly description: string;
  readonly type: ErrorTypeValue;
}

export interface ValidationDomainError extends DomainError {
  readonly type: typeof ErrorType.Validation;
  readonly errors: readonly DomainError[];
}

export function isValidationError(error: DomainError): error is ValidationDomainError {
  return error.type === ErrorType.Validation && Array.isArray((error as ValidationDomainError).errors);
}

export const Errors = {
  none: { code: "", description: "", type: ErrorType.Failure } as DomainError,
  nullValue: {
    code: "General.Null",
    description: "Null value was provided.",
    type: ErrorType.Failure,
  } as DomainError,
  failure(code: string, description: string): DomainError {
    return { code, description, type: ErrorType.Failure };
  },
  validationItem(code: string, description: string): DomainError {
    return { code, description, type: ErrorType.Validation };
  },
  validation(errors: readonly DomainError[]): ValidationDomainError {
    return {
      code: "General.Validation",
      description: "One or more validation errors occurred.",
      type: ErrorType.Validation,
      errors,
    };
  },
  problem(code: string, description: string): DomainError {
    return { code, description, type: ErrorType.Problem };
  },
  notFound(code: string, description: string): DomainError {
    return { code, description, type: ErrorType.NotFound };
  },
  conflict(code: string, description: string): DomainError {
    return { code, description, type: ErrorType.Conflict };
  },
} as const;

export type Result<T = void> =
  | { readonly isSuccess: true; readonly isFailure: false; readonly value: T }
  | { readonly isSuccess: false; readonly isFailure: true; readonly error: DomainError };

export const Result = {
  ok<T = void>(value?: T): Result<T> {
    return {
      isSuccess: true,
      isFailure: false,
      value: value as T,
    };
  },
  fail<T = never>(error: DomainError): Result<T> {
    return {
      isSuccess: false,
      isFailure: true,
      error,
    };
  },
} as const;
