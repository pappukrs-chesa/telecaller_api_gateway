-- Phase 6: link a telecaller sales user to its SAP sales employee, so a
-- handover can assign the SAP SalesOpportunity to the right SalesPersonCode
-- (the universal join key used by the live sales dashboard, D:\sales-final:
-- user.employeeCode == SalesOpportunities.SalesPerson).
ALTER TABLE login
  ADD COLUMN sap_employee_id INT NULL AFTER role,
  ADD COLUMN sales_person_code INT NULL AFTER sap_employee_id;
