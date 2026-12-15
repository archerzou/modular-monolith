import { Entity } from "../../../../common/domain/index.js";

export interface CustomerProps {
  readonly id: string;
  readonly email: string;
  firstName: string;
  lastName: string;
  readonly createdAtUtc: Date;
}

export class Customer extends Entity {
  private readonly props: CustomerProps;

  private constructor(props: CustomerProps) {
    super();
    this.props = props;
  }

  public get id(): string {
    return this.props.id;
  }
  public get email(): string {
    return this.props.email;
  }
  public get firstName(): string {
    return this.props.firstName;
  }
  public get lastName(): string {
    return this.props.lastName;
  }
  public get fullName(): string {
    return `${this.props.firstName} ${this.props.lastName}`.trim();
  }
  public get createdAtUtc(): Date {
    return this.props.createdAtUtc;
  }

  public static create(params: CustomerProps): Customer {
    return new Customer({
      id: params.id,
      email: params.email.trim().toLowerCase(),
      firstName: params.firstName.trim(),
      lastName: params.lastName.trim(),
      createdAtUtc: params.createdAtUtc,
    });
  }

  public static rehydrate(props: CustomerProps): Customer {
    return new Customer({ ...props });
  }

  public updateName(firstName: string, lastName: string): void {
    this.props.firstName = firstName.trim();
    this.props.lastName = lastName.trim();
  }
}
