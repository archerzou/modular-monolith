using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ModularMonolith.Modules.Shipments.Database.Migrations;

/// <inheritdoc />
public partial class _20261208151235_InitialCreate : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.EnsureSchema(
            name: "shipments");

        migrationBuilder.CreateTable(
            name: "cancelled_orders",
            schema: "shipments",
            columns: table => new
            {
                order_id = table.Column<Guid>(type: "uuid", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_cancelled_orders", x => x.order_id);
            });

        migrationBuilder.CreateTable(
            name: "inbox_message_consumers",
            schema: "shipments",
            columns: table => new
            {
                inbox_message_id = table.Column<Guid>(type: "uuid", nullable: false),
                name = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_inbox_message_consumers", x => new { x.inbox_message_id, x.name });
            });

        migrationBuilder.CreateTable(
            name: "inbox_messages",
            schema: "shipments",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                type = table.Column<string>(type: "character varying(300)", maxLength: 300, nullable: false),
                content = table.Column<string>(type: "jsonb", nullable: false),
                occurred_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                processed_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_inbox_messages", x => x.id);
            });

        migrationBuilder.CreateTable(
            name: "outbox_message_consumers",
            schema: "shipments",
            columns: table => new
            {
                outbox_message_id = table.Column<Guid>(type: "uuid", nullable: false),
                name = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_outbox_message_consumers", x => new { x.outbox_message_id, x.name });
            });

        migrationBuilder.CreateTable(
            name: "outbox_messages",
            schema: "shipments",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                type = table.Column<string>(type: "character varying(300)", maxLength: 300, nullable: false),
                content = table.Column<string>(type: "jsonb", nullable: false),
                trace_parent = table.Column<string>(type: "character varying(128)", maxLength: 128, nullable: true),
                occurred_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                processed_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                error = table.Column<string>(type: "character varying(2000)", maxLength: 2000, nullable: true),
                attempt_count = table.Column<int>(type: "integer", nullable: false, defaultValue: 0),
                next_attempt_on_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_outbox_messages", x => x.id);
            });

        migrationBuilder.CreateTable(
            name: "shipments",
            schema: "shipments",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                shipment_number = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: false),
                order_id = table.Column<Guid>(type: "uuid", nullable: false),
                customer_id = table.Column<Guid>(type: "uuid", nullable: true),
                order_number = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: false),
                recipient_name = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: false),
                shipping_street = table.Column<string>(type: "character varying(250)", maxLength: 250, nullable: false),
                shipping_city = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false),
                shipping_country = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false),
                shipping_postal_code = table.Column<string>(type: "character varying(30)", maxLength: 30, nullable: false),
                status = table.Column<string>(type: "character varying(30)", maxLength: 30, nullable: false),
                carrier = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: true),
                tracking_code = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: true),
                created_at_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                updated_at_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                dispatched_at_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                delivered_at_utc = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_shipments", x => x.id);
                table.CheckConstraint("ck_shipments_status", "status IN ('Pending', 'Picking', 'Packed', 'Dispatched', 'Delivered', 'Cancelled')");
            });

        migrationBuilder.CreateTable(
            name: "shipment_items",
            schema: "shipments",
            columns: table => new
            {
                id = table.Column<Guid>(type: "uuid", nullable: false),
                shipment_id = table.Column<Guid>(type: "uuid", nullable: false),
                product_id = table.Column<Guid>(type: "uuid", nullable: false),
                sku = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: false),
                product_name = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: false),
                quantity = table.Column<int>(type: "integer", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_shipment_items", x => x.id);
                table.CheckConstraint("ck_shipment_items_quantity", "quantity > 0");
                table.ForeignKey(
                    name: "fk_shipment_items_shipments_shipment_id",
                    column: x => x.shipment_id,
                    principalSchema: "shipments",
                    principalTable: "shipments",
                    principalColumn: "id",
                    onDelete: ReferentialAction.Cascade);
            });

        migrationBuilder.CreateIndex(
            name: "ix_inbox_messages_processed_on_utc",
            schema: "shipments",
            table: "inbox_messages",
            column: "processed_on_utc");

        migrationBuilder.CreateIndex(
            name: "ix_outbox_messages_pending",
            schema: "shipments",
            table: "outbox_messages",
            column: "occurred_on_utc",
            filter: "processed_on_utc IS NULL");

        migrationBuilder.CreateIndex(
            name: "ix_outbox_messages_processed_on_utc",
            schema: "shipments",
            table: "outbox_messages",
            column: "processed_on_utc",
            filter: "processed_on_utc IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ix_shipment_items_shipment_id",
            schema: "shipments",
            table: "shipment_items",
            column: "shipment_id");

        migrationBuilder.CreateIndex(
            name: "ix_shipments_created_at_utc",
            schema: "shipments",
            table: "shipments",
            column: "created_at_utc");

        migrationBuilder.CreateIndex(
            name: "ix_shipments_customer_id_created_at_utc",
            schema: "shipments",
            table: "shipments",
            columns: new[] { "customer_id", "created_at_utc" });

        migrationBuilder.CreateIndex(
            name: "ix_shipments_order_id",
            schema: "shipments",
            table: "shipments",
            column: "order_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_shipments_shipment_number",
            schema: "shipments",
            table: "shipments",
            column: "shipment_number",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_shipments_status",
            schema: "shipments",
            table: "shipments",
            column: "status");
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropTable(
            name: "cancelled_orders",
            schema: "shipments");

        migrationBuilder.DropTable(
            name: "inbox_message_consumers",
            schema: "shipments");

        migrationBuilder.DropTable(
            name: "inbox_messages",
            schema: "shipments");

        migrationBuilder.DropTable(
            name: "outbox_message_consumers",
            schema: "shipments");

        migrationBuilder.DropTable(
            name: "outbox_messages",
            schema: "shipments");

        migrationBuilder.DropTable(
            name: "shipment_items",
            schema: "shipments");

        migrationBuilder.DropTable(
            name: "shipments",
            schema: "shipments");
    }
}
